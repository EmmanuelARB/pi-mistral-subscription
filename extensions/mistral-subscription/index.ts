import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type BudgetLevel,
  type FetchLike,
  fetchMistralBudget,
  formatBudgetLine,
  formatBudgetSummary,
  type MistralBudget,
  vibeBudgetLevel,
} from "../../src/mistral-budget.ts";
import {
  defaultAgentDir,
  euroPriceFor,
  fetchMistralCatalog,
  isFetchFresh,
  type PriceSet,
  readCatalogCache,
  writeCatalogCache,
} from "../../src/mistral-catalog.ts";
import { mistralOAuth } from "../../src/mistral-oauth.ts";
import { unavailableModelIds, withDiscoveredModels } from "../../src/mistral-overlay.ts";
import { mistralTransport } from "../../src/mistral-transport.ts";
import {
  MISTRAL_API_ID,
  MISTRAL_BASE_URL,
  MISTRAL_PROVIDER_ID,
  MISTRAL_SUBSCRIPTION_PROVIDER_ID,
  MODELS,
} from "../../src/models.ts";

function warnIfDeprecated(model: ExtensionContext["model"], ctx: ExtensionContext) {
  if (model?.provider !== MISTRAL_SUBSCRIPTION_PROVIDER_ID) return;
  const replacement = model.id === "devstral-small-latest" ? "devstral-latest" : model.id;
  ctx.ui.notify(
    `${MISTRAL_SUBSCRIPTION_PROVIDER_ID} is deprecated. Run /login, sign in to Mistral, and use mistral/${replacement}.`,
    "warning",
  );
}

function usesSignIn(model: ExtensionContext["model"], ctx: ExtensionContext): model is NonNullable<typeof model> {
  return (
    (model?.provider === MISTRAL_PROVIDER_ID || model?.provider === MISTRAL_SUBSCRIPTION_PROVIDER_ID) &&
    ctx.modelRegistry.isUsingOAuth(model)
  );
}

function onSubscription(model: ExtensionContext["model"], ctx: ExtensionContext): boolean {
  return usesSignIn(model, ctx);
}

export type MistralSubscriptionDependencies = {
  /** Injected by tests; defaults to the global fetch. */
  fetch?: FetchLike;
  /** Injected by tests; defaults to Date.now. */
  now?: () => number;
  /** Injected by tests; defaults to Pi's agent directory. */
  agentDir?: string;
  /** Injectable task scheduler; production work is tracked and fire-and-forget. */
  schedule?: (task: () => Promise<void>) => void;
};

export default function mistralSubscriptionExtension(
  pi: ExtensionAPI,
  dependencies: MistralSubscriptionDependencies = {},
) {
  const fetchLike: FetchLike = dependencies.fetch ?? globalThis.fetch.bind(globalThis);
  const now: () => number = dependencies.now ?? Date.now;
  const agentDir = dependencies.agentDir ?? defaultAgentDir();
  const backgroundTasks = new Set<Promise<void>>();
  const scheduleBackground =
    dependencies.schedule ??
    ((task: () => Promise<void>) => {
      const promise = Promise.resolve()
        .then(task)
        .catch(() => {})
        .finally(() => backgroundTasks.delete(promise));
      backgroundTasks.add(promise);
    });
  // Models Mistral serves beyond Pi's catalog, from the last successful read.
  // Only a browser sign-in reaches them: `oauth.modifyModels` is the hook Pi
  // runs with a stored OAuth credential, so API-key use of `mistral` keeps
  // exactly the catalog Pi ships, and nothing here is fetched for it.
  const cachedCatalog = readCatalogCache(agentDir);
  let discovered = cachedCatalog?.models ?? [];
  let euroPrices: Record<string, PriceSet> = cachedCatalog?.euroPrices ?? {};
  let catalogFetchedAt = cachedCatalog?.fetchedAt ?? 0;
  let catalogRetryAt = 0;
  let catalogInFlight: Promise<void> | null = null;
  const CATALOG_RETRY_MS = 5 * 60 * 1000;
  // IDs supplied by Pi before this extension appends its discoveries. Keeping
  // this separate from getAll() prevents our own models becoming "known" on
  // the next refresh and disappearing from the new catalog.
  let piCatalogIds = new Set<string>();
  // Keep the registry, not an event-derived boolean: its auth snapshot changes
  // on login/logout even when the selected model stays the same. The gate runs
  // at payload time and also rejects an explicit key that differs from the
  // current OAuth key, so request-level API-key overrides stay unattributed.
  let modelRegistry: ExtensionContext["modelRegistry"] | undefined;
  const streamSimple = mistralTransport(async (model, options) => {
    const registry = modelRegistry;
    if (
      !registry ||
      (model.provider !== MISTRAL_PROVIDER_ID && model.provider !== MISTRAL_SUBSCRIPTION_PROVIDER_ID) ||
      !registry.isUsingOAuth(model)
    ) {
      return false;
    }
    const oauthKey = await registry.getApiKeyForProvider(model.provider);
    if (!oauthKey) throw new Error("Mistral subscription credentials could not be resolved");
    return options?.apiKey === undefined || options.apiKey === oauthKey;
  });

  const providerRegistration = () => ({
    api: MISTRAL_API_ID,
    streamSimple,
    oauth: {
      ...mistralOAuth,
      modifyModels: (models: Model<Api>[]) => {
        piCatalogIds = new Set(models.map((model) => model.id));
        return withDiscoveredModels(models, discovered);
      },
    },
  });

  pi.registerProvider(MISTRAL_PROVIDER_ID, providerRegistration());

  // Without this provider, existing settings and sessions silently fall back to
  // another provider or model. It keeps them working until they move to `mistral`.
  pi.registerProvider(MISTRAL_SUBSCRIPTION_PROVIDER_ID, {
    name: "Mistral subscription (deprecated)",
    baseUrl: MISTRAL_BASE_URL,
    api: MISTRAL_API_ID,
    streamSimple,
    authHeader: true,
    models: [...MODELS],
    oauth: { ...mistralOAuth, name: "Mistral subscription (deprecated)" },
  });

  // The plan budget footer line. Refreshed at most once per TTL window; the
  // reads are free platform reads, so the TTL is politeness, not cost.
  const BUDGET_STATUS_KEY = "mistral-budget";
  const BUDGET_CACHE_TTL_MS = 10 * 60 * 1000;
  const BUDGET_RETRY_MS = 60 * 1000;
  let budgetCache: { at: number; budget: MistralBudget } | null = null;
  let budgetRetryAt = 0;
  let budgetInFlight: Promise<MistralBudget | null> | null = null;
  let budgetGeneration = 0;
  let lastBudgetNotification: BudgetLevel | null = null;
  function rememberContext(ctx: ExtensionContext) {
    modelRegistry = ctx.modelRegistry;
  }

  function resetBudgetState() {
    budgetGeneration += 1;
    budgetCache = null;
    budgetRetryAt = 0;
    budgetInFlight = null;
    lastBudgetNotification = null;
  }

  function readBudget(ctx: ExtensionContext, { force = false } = {}): Promise<MistralBudget | null> {
    // Print and JSON modes have nowhere to show a status, and slash commands need UI anyway.
    if (process.env.PI_OFFLINE !== undefined || !ctx.hasUI || !onSubscription(ctx.model, ctx)) {
      return Promise.resolve(null);
    }
    if (budgetInFlight) return budgetInFlight;
    const generation = budgetGeneration;
    const promise = readBudgetInternal(ctx, force, generation).finally(() => {
      if (budgetInFlight === promise) budgetInFlight = null;
    });
    budgetInFlight = promise;
    return promise;
  }

  async function readBudgetInternal(
    ctx: ExtensionContext,
    force: boolean,
    generation: number,
  ): Promise<MistralBudget | null> {
    if (!force && now() < budgetRetryAt) return null;
    if (!force && budgetCache && now() - budgetCache.at < BUDGET_CACHE_TTL_MS) return budgetCache.budget;
    // The deprecated provider stores its sign-in under its own id.
    const keyProvider =
      ctx.model?.provider === MISTRAL_SUBSCRIPTION_PROVIDER_ID ? MISTRAL_SUBSCRIPTION_PROVIDER_ID : MISTRAL_PROVIDER_ID;
    const apiKey = await ctx.modelRegistry.getApiKeyForProvider(keyProvider);
    if (generation !== budgetGeneration) return null;
    if (!apiKey) {
      budgetRetryAt = now() + BUDGET_RETRY_MS;
      return null;
    }
    const budget = await fetchMistralBudget(fetchLike, apiKey);
    if (generation !== budgetGeneration) return null;
    if (!budget) {
      budgetRetryAt = now() + BUDGET_RETRY_MS;
      return null;
    }
    budgetRetryAt = 0;
    budgetCache = { at: now(), budget };
    return budget;
  }

  async function showBudgetStatus(ctx: ExtensionContext, { force = false } = {}) {
    if (!onSubscription(ctx.model, ctx)) {
      resetBudgetState();
      if (ctx.hasUI) ctx.ui.setStatus(BUDGET_STATUS_KEY, undefined);
      return;
    }
    const generation = budgetGeneration;
    const budget = await readBudget(ctx, { force });
    if (generation !== budgetGeneration) return;
    if (!onSubscription(ctx.model, ctx)) {
      if (ctx.hasUI) ctx.ui.setStatus(BUDGET_STATUS_KEY, undefined);
      return;
    }
    if (!budget) return;
    const line = formatBudgetLine(budget);
    // notify travels to Paseo as a timeline notification; setStatus stays in the Pi footer.
    if (line) ctx.ui.setStatus(BUDGET_STATUS_KEY, line);
    const level = vibeBudgetLevel(budget);
    if (level === "ok") {
      lastBudgetNotification = null;
      return;
    }
    if (lastBudgetNotification === level) return;
    lastBudgetNotification = level;
    if (level === "exhausted") {
      ctx.ui.notify(
        "Mistral plan budget is exhausted; requests will fail with 402 until it resets. Pay-as-you-go is off by default.",
        "error",
      );
    } else {
      ctx.ui.notify("Mistral plan budget is almost exhausted.", "warning");
    }
  }

  /**
   * Adds the models Mistral serves beyond Pi's catalog. Pi's own catalog stays
   * the source for everything it lists, and only the sign-in is extended: an
   * API-key setup never reaches this path, and `PI_OFFLINE` keeps it local.
   * A catalog problem never interrupts a session.
   */
  function refreshCatalog(ctx: ExtensionContext): Promise<void> {
    if (catalogInFlight) return catalogInFlight;
    const promise = refreshCatalogInternal(ctx).finally(() => {
      if (catalogInFlight === promise) catalogInFlight = null;
    });
    catalogInFlight = promise;
    return promise;
  }

  async function refreshCatalogInternal(ctx: ExtensionContext) {
    try {
      if (process.env.PI_OFFLINE !== undefined) return;
      if (isFetchFresh(catalogFetchedAt, now()) || now() < catalogRetryAt) return;
      const all = ctx.modelRegistry.getAll();
      const signedIn = all.find((model) => model.provider === MISTRAL_PROVIDER_ID && model.api === MISTRAL_API_ID);
      if (!signedIn || !ctx.modelRegistry.isUsingOAuth(signedIn)) return;
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider(MISTRAL_PROVIDER_ID);
      if (!apiKey) return;
      const knownIds = new Set(piCatalogIds);
      if (knownIds.size === 0) {
        // A context that has not composed OAuth models yet can still provide a
        // useful fallback; exclude our own additions from that fallback.
        const discoveredIds = new Set(discovered.map((model) => model.id));
        for (const model of all) {
          if (model.provider === MISTRAL_PROVIDER_ID && !discoveredIds.has(model.id)) knownIds.add(model.id);
        }
      }
      const previousIds = new Set(discovered.map((model) => model.id));
      const catalog = await fetchMistralCatalog(fetchLike, apiKey, {
        knownIds,
        excludedIds: unavailableModelIds,
        now: now(),
      });
      if (!catalog) {
        catalogRetryAt = now() + CATALOG_RETRY_MS;
        return;
      }
      catalogRetryAt = 0;
      const added = catalog.models
        .filter((model) => !knownIds.has(model.id) && !previousIds.has(model.id))
        .map((model) => model.id);
      discovered = catalog.models;
      euroPrices = catalog.euroPrices;
      catalogFetchedAt = catalog.fetchedAt;
      writeCatalogCache(agentDir, catalog);
      // Pi recomposes the provider, so the new models land without a restart.
      pi.registerProvider(MISTRAL_PROVIDER_ID, providerRegistration());
      if (added.length > 0 && ctx.hasUI) {
        ctx.ui.notify(`Mistral catalog: added ${added.join(", ")} from the Mistral API.`, "info");
      }
    } catch {
      // Keep the session and the catalog we already have.
    }
  }

  pi.on("session_start", (_event, ctx) => {
    warnIfDeprecated(ctx.model, ctx);
    rememberContext(ctx);
    resetBudgetState();
    scheduleBackground(() => refreshCatalog(ctx));
    scheduleBackground(() => showBudgetStatus(ctx, { force: true }));
  });
  pi.on("model_select", (event, ctx) => {
    warnIfDeprecated(event.model, ctx);
    rememberContext(ctx);
    scheduleBackground(() => refreshCatalog(ctx));
    if (!onSubscription(event.model, ctx)) {
      resetBudgetState();
      ctx.ui.setStatus(BUDGET_STATUS_KEY, undefined);
    } else {
      scheduleBackground(() => showBudgetStatus(ctx));
    }
  });
  // Network refreshes never hold up the UI. Positive and negative caches bound
  // their frequency, and the scheduler contains any unexpected failure.
  pi.on("turn_end", (_event, ctx) => {
    rememberContext(ctx);
    scheduleBackground(() => refreshCatalog(ctx));
    scheduleBackground(() => showBudgetStatus(ctx));
  });

  pi.registerCommand("mistral-subscription-status", {
    description: "Show the Mistral subscription sign-in state and plan budget",
    handler: async (_args, ctx) => {
      rememberContext(ctx);
      if (!onSubscription(ctx.model, ctx)) {
        resetBudgetState();
        ctx.ui.notify("No Mistral sign-in is active. Run /login and choose Mistral to use your plan.", "info");
        return;
      }
      if (process.env.PI_OFFLINE !== undefined) {
        ctx.ui.notify("Mistral budget reads are disabled while PI_OFFLINE is set.", "info");
        return;
      }
      const budget = await readBudget(ctx, { force: true });
      if (!budget) {
        ctx.ui.notify("Mistral did not answer the plan budget reads.", "warning");
        return;
      }
      const summary = formatBudgetSummary(budget);
      const price = formatModelPrice(ctx.model, euroPrices);
      const lines = [summary, price].filter((line): line is string => line !== null);
      ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "Mistral answered without budget details.", "info");
    },
  });
}

function formatRate(value: number): string {
  return `${Number(value.toFixed(4))}`;
}

/** The active model's published euro rates, which the plan is billed against. */
function formatModelPrice(model: ExtensionContext["model"], euroPrices: Record<string, PriceSet>): string | null {
  if (model?.provider !== MISTRAL_PROVIDER_ID) return null;
  const price = euroPriceFor(euroPrices, model.id);
  if (!price) return null;
  return `${model.name}: ${formatRate(price.input)} €/M input · ${formatRate(price.cacheRead)} €/M cached · ${formatRate(
    price.output,
  )} €/M output`;
}
