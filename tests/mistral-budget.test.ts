import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import type { ExtensionAPI, ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";

import mistralSubscriptionExtension from "../extensions/mistral-subscription/index.ts";
import {
  type FetchLike,
  fetchMistralBudget,
  formatBudgetLine,
  formatBudgetSummary,
  vibeBudgetLevel,
} from "../src/mistral-budget.ts";
import { writeCatalogCache } from "../src/mistral-catalog.ts";
import { MISTRAL_PROVIDER_ID } from "../src/models.ts";

let TEST_AGENT_DIR = "";

beforeEach(() => {
  TEST_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-mistral-budget-"));
});

afterEach(() => {
  rmSync(TEST_AGENT_DIR, { recursive: true, force: true });
});

function jsonResponse(payload: unknown): Response {
  return Response.json(payload, { status: 200 });
}

function budgetFetch(budget: unknown, subscription: unknown, calls?: { count: number }): FetchLike {
  return async (url) => {
    if (calls) calls.count++;
    if (url.endsWith("/v1/billing/budget")) return jsonResponse(budget);
    if (url.endsWith("/v1/billing/subscription")) return jsonResponse(subscription);
    throw new Error(`unexpected url: ${url}`);
  };
}

const BUDGET_PAYLOAD = {
  vibe_budget: { usage_percentage: 93.34, initial_budget: 255, currency: "EUR", reset_at: "2026-12-01T00:00:00Z" },
  api_budget: { usage_percentage: 100, initial_budget: 25.5, currency: "EUR", reset_at: "2026-12-01T00:00:00Z" },
};
const SUBSCRIPTION_PAYLOAD = { plan_name: "INDIVIDUAL", payg_enabled: false, vibe_payg_enabled: false };

test("fetchMistralBudget parses the plan, both budgets and pay-as-you-go", async () => {
  const budget = await fetchMistralBudget(budgetFetch(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD), "test-key");
  assert.ok(budget);
  assert.equal(budget.plan, "INDIVIDUAL");
  assert.equal(budget.payAsYouGoEnabled, false);
  assert.equal(budget.vibe?.used, 0.9334);
  assert.equal(budget.vibe?.initial, 255);
  assert.equal(budget.vibe?.currency, "EUR");
  assert.equal(budget.api?.used, 1);
});

test("fetchMistralBudget tolerates a missing subscription read", async () => {
  const budget = await fetchMistralBudget(budgetFetch(BUDGET_PAYLOAD, { plan_name: "" }, { count: 0 }), "test-key");
  assert.ok(budget);
  assert.equal(budget.plan, null);
  assert.equal(budget.payAsYouGoEnabled, null);
});

test("fetchMistralBudget returns null when the budget read fails", async () => {
  const failing = (async () => Response.json({}, { status: 403 })) as FetchLike;
  assert.equal(await fetchMistralBudget(failing, "test-key"), null);
});

test("budget reads are bounded by an abort timeout", { timeout: 250 }, async () => {
  const fetchLike: FetchLike = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("missing abort signal"));
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

  assert.equal(await fetchMistralBudget(fetchLike, "test-key", { timeoutMs: 5 }), null);
});

test("formatBudgetLine shows the remaining plan budget and reset date", () => {
  const budget = {
    plan: "INDIVIDUAL",
    payAsYouGoEnabled: false,
    vibe: { used: 0.9334, initial: 255, currency: "EUR", resetAt: "2026-12-01T00:00:00Z" },
    api: { used: 1, initial: 25.5, currency: "EUR", resetAt: null },
  };
  assert.equal(formatBudgetLine(budget), "Mistral plan: €16.98 of €255 left · resets 1 Dec");
  assert.equal(vibeBudgetLevel(budget), "low");
});

test("formatBudgetLine reports an exhausted plan budget", () => {
  const budget = {
    plan: null,
    payAsYouGoEnabled: null,
    vibe: { used: 1, initial: 255, currency: "EUR", resetAt: "2026-12-01T00:00:00Z" },
    api: null,
  };
  assert.equal(formatBudgetLine(budget), "Mistral plan budget exhausted · resets 1 Dec");
  assert.equal(vibeBudgetLevel(budget), "exhausted");
});

test("reset dates do not depend on the host timezone", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Pacific/Honolulu";
  try {
    const budget = {
      plan: null,
      payAsYouGoEnabled: null,
      vibe: { used: 0.5, initial: 100, currency: "EUR", resetAt: "2026-12-01T00:00:00Z" },
      api: null,
    };
    assert.equal(formatBudgetLine(budget), "Mistral plan: €50.00 of €100 left · resets 1 Dec");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("formatBudgetSummary lists the plan and both budgets", () => {
  const budget = {
    plan: "INDIVIDUAL",
    payAsYouGoEnabled: false,
    vibe: { used: 0.9334, initial: 255, currency: "EUR", resetAt: "2026-12-01T00:00:00Z" },
    api: { used: 1, initial: 25.5, currency: "EUR", resetAt: null },
  };
  assert.equal(
    formatBudgetSummary(budget),
    [
      "Mistral plan: INDIVIDUAL · pay-as-you-go off",
      "Vibe Code budget: 93.3% of €255 used · resets 1 Dec",
      "API budget: 100.0% of €25.50 used",
    ].join("\n"),
  );
});

test("formatBudgetSummary distinguishes enabled and unknown pay-as-you-go", () => {
  const budget = {
    plan: "INDIVIDUAL",
    payAsYouGoEnabled: true,
    vibe: null,
    api: null,
  };
  assert.equal(formatBudgetSummary(budget), "Mistral plan: INDIVIDUAL · pay-as-you-go on");
  assert.equal(formatBudgetSummary({ ...budget, payAsYouGoEnabled: null }), "Mistral plan: INDIVIDUAL");
});

type Captured = {
  registrations: Map<string, ProviderConfig>;
  handlers: Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  statuses: Map<string, string | undefined>;
  notifications: Array<{ message: string; type?: string }>;
  fetchCount: { count: number };
  flush: () => Promise<void>;
};

type LoadOptions = {
  autoFlush?: boolean;
  fetch?: FetchLike;
};

function loadExtension(
  budget: unknown,
  subscription: unknown,
  clock: { at: number },
  options: LoadOptions = {},
): Captured {
  const pending: Promise<void>[] = [];
  const flush = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };
  const captured: Captured = {
    registrations: new Map(),
    handlers: new Map(),
    commands: new Map(),
    statuses: new Map(),
    notifications: [],
    fetchCount: { count: 0 },
    flush,
  };
  // Keep these budget tests isolated from catalog discovery now that OAuth
  // detection no longer depends on visible models. Their clock often starts at
  // zero, while a fresh cache requires a positive fetchedAt no later than now.
  clock.at = Math.max(1, clock.at);
  writeCatalogCache(TEST_AGENT_DIR, {
    version: 1,
    fetchedAt: clock.at,
    models: [],
    euroPrices: {},
  });
  mistralSubscriptionExtension(
    {
      registerProvider: (id: string, config: ProviderConfig) => captured.registrations.set(id, config),
      registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
        captured.commands.set(name, command),
      on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) =>
        captured.handlers.set(event, async (event, ctx) => {
          await handler(event, ctx);
          if (options.autoFlush ?? true) await flush();
        }),
      getThinkingLevel: () => "high",
      setModel: async () => {},
      setThinkingLevel: () => {},
    } as unknown as ExtensionAPI,
    {
      fetch: options.fetch ?? budgetFetch(budget, subscription, captured.fetchCount),
      now: () => clock.at,
      agentDir: TEST_AGENT_DIR,
      schedule: (task) => {
        const promise = Promise.resolve().then(task);
        pending.push(promise);
        void promise.catch(() => {});
      },
    },
  );
  return captured;
}

function fakeContext(
  captured: Captured,
  provider = MISTRAL_PROVIDER_ID,
  signedIn: boolean | (() => boolean) = true,
): ExtensionContext {
  const isSignedIn = typeof signedIn === "function" ? signedIn : () => signedIn;
  return {
    hasUI: true,
    model: { provider, id: "mistral-large-4" },
    modelRegistry: {
      getAll: () => [],
      isUsingOAuth: (model: { provider?: string }) => model?.provider === MISTRAL_PROVIDER_ID && isSignedIn(),
      getApiKeyForProvider: async () => "test-key",
      find: () => undefined,
    },
    ui: {
      notify: (message: string, type?: string) => captured.notifications.push({ message, type }),
      setStatus: (key: string, text: string | undefined) => captured.statuses.set(key, text),
    },
  } as unknown as ExtensionContext;
}

test("session_start shows the plan budget in the footer while signed in", async () => {
  const clock = { at: 0 };
  const calm = {
    ...BUDGET_PAYLOAD,
    vibe_budget: { ...BUDGET_PAYLOAD.vibe_budget, usage_percentage: 53.34 },
  };
  const captured = loadExtension(calm, SUBSCRIPTION_PAYLOAD, clock);
  await captured.handlers.get("session_start")?.({ reason: "new" }, fakeContext(captured));
  assert.equal(captured.fetchCount.count, 2, "budget and subscription reads");
  assert.equal(captured.statuses.get("mistral-budget"), "Mistral plan: €119 of €255 left · resets 1 Dec");
  assert.equal(captured.notifications.length, 0, "53.3% used stays below the warning threshold");
});

test("session_start fetches nothing without a sign-in and clears the footer", async () => {
  const clock = { at: 0 };
  const captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock);
  const ctx = fakeContext(captured, "another-provider");
  await captured.handlers.get("session_start")?.({ reason: "new" }, ctx);
  await captured.handlers.get("model_select")?.({ model: ctx.model }, ctx);
  assert.equal(captured.fetchCount.count, 0);
  assert.equal(captured.statuses.get("mistral-budget"), undefined);
});

test("turn_end clears the footer after logout without a model change", async () => {
  const clock = { at: 0 };
  const captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock);
  let signedIn = true;
  const ctx = fakeContext(captured, MISTRAL_PROVIDER_ID, () => signedIn);
  await captured.handlers.get("session_start")?.({ reason: "new" }, ctx);
  assert.ok(captured.statuses.get("mistral-budget"));

  signedIn = false;
  await captured.handlers.get("turn_end")?.({}, ctx);
  assert.equal(captured.statuses.get("mistral-budget"), undefined);
  assert.equal(captured.fetchCount.count, 2, "logout does not trigger another budget read");
});

test("PI_OFFLINE presence disables budget reads and explains the status command", async () => {
  const previousOffline = process.env.PI_OFFLINE;
  try {
    for (const value of ["1", "0"]) {
      const clock = { at: 0 };
      const captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock);
      const ctx = fakeContext(captured);
      process.env.PI_OFFLINE = value;
      await captured.handlers.get("session_start")?.({ reason: "new" }, ctx);
      await captured.commands.get("mistral-subscription-status")?.handler("", ctx);
      assert.equal(captured.fetchCount.count, 0, `PI_OFFLINE=${value} must disable reads`);
      assert.equal(captured.statuses.get("mistral-budget"), undefined);
      assert.match(captured.notifications.at(-1)?.message ?? "", /PI_OFFLINE/);
    }
  } finally {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
  }
});

test("exhaustion is reported after an earlier low-budget warning", async () => {
  const clock = { at: 0 };
  const budget = {
    ...BUDGET_PAYLOAD,
    vibe_budget: { ...BUDGET_PAYLOAD.vibe_budget, usage_percentage: 93.34 },
  };
  const captured = loadExtension(budget, SUBSCRIPTION_PAYLOAD, clock);
  const ctx = fakeContext(captured);
  await captured.handlers.get("session_start")?.({ reason: "new" }, ctx);
  assert.equal(captured.notifications.length, 1);
  assert.equal(captured.notifications[0]?.type, "warning");

  clock.at += 10 * 60 * 1000;
  budget.vibe_budget.usage_percentage = 100;
  await captured.handlers.get("turn_end")?.({}, ctx);
  assert.equal(captured.notifications.length, 2);
  assert.equal(captured.notifications[1]?.type, "error");
  assert.match(captured.notifications[1]?.message ?? "", /exhausted/);

  await captured.handlers.get("turn_end")?.({}, ctx);
  assert.equal(captured.notifications.length, 2, "the same level is not reported twice");
});

test("an exhausted plan budget notifies once per session", async () => {
  const clock = { at: 0 };
  const exhausted = {
    vibe_budget: { usage_percentage: 100, initial_budget: 255, currency: "EUR", reset_at: "2026-12-01T00:00:00Z" },
  };
  const captured = loadExtension(exhausted, SUBSCRIPTION_PAYLOAD, clock);
  await captured.handlers.get("session_start")?.({ reason: "new" }, fakeContext(captured));
  assert.equal(captured.statuses.get("mistral-budget"), "Mistral plan budget exhausted · resets 1 Dec");
  assert.equal(captured.notifications.length, 1);
  assert.equal(captured.notifications[0]?.type, "error");
  await captured.handlers.get("turn_end")?.({}, fakeContext(captured));
  assert.equal(captured.notifications.length, 1, "the exhaustion notice fires once per session");
});

test("turn_end refreshes at most once per cache window", async () => {
  const clock = { at: 0 };
  const captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock);
  const ctx = fakeContext(captured);
  await captured.handlers.get("session_start")?.({ reason: "new" }, ctx);
  await captured.handlers.get("turn_end")?.({}, ctx);
  clock.at += 10 * 60 * 1000;
  await captured.handlers.get("turn_end")?.({}, ctx);
  assert.equal(captured.fetchCount.count, 4, "one refresh per cache window");
});

test("failed budget reads back off between turns", async () => {
  const clock = { at: 0 };
  const captured = loadExtension(null, SUBSCRIPTION_PAYLOAD, clock);
  const ctx = fakeContext(captured);
  await captured.handlers.get("session_start")?.({ reason: "new" }, ctx);
  assert.equal(captured.fetchCount.count, 2);

  await captured.handlers.get("turn_end")?.({}, ctx);
  clock.at += 30_000;
  await captured.handlers.get("turn_end")?.({}, ctx);
  assert.equal(captured.fetchCount.count, 2, "failures are not retried every turn");

  clock.at += 30_000;
  await captured.handlers.get("turn_end")?.({}, ctx);
  assert.equal(captured.fetchCount.count, 4, "the retry window eventually expires");
});

test("the status command reports the plan budget while signed in", async () => {
  const clock = { at: 0 };
  const captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock);
  await captured.commands.get("mistral-subscription-status")?.handler("", fakeContext(captured));
  assert.equal(captured.notifications.length, 1);
  assert.match(captured.notifications[0]?.message ?? "", /^Mistral plan: INDIVIDUAL/);
  assert.match(captured.notifications[0]?.message ?? "", /Vibe Code budget: 93\.3% of €255 used/);
});

test("the status command explains a missing sign-in", async () => {
  const clock = { at: 0 };
  const captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock);
  await captured.commands.get("mistral-subscription-status")?.handler("", fakeContext(captured, "another-provider"));
  assert.equal(captured.fetchCount.count, 0);
  assert.match(captured.notifications[0]?.message ?? "", /No Mistral sign-in is active/);
});

test("concurrent events share one in-flight budget read", async () => {
  const clock = { at: 0 };
  const resolvers: (() => void)[] = [];
  let captured!: Captured;
  const fetchLike: FetchLike = (url) => {
    captured.fetchCount.count += 1;
    const payload = url.endsWith("/budget") ? BUDGET_PAYLOAD : SUBSCRIPTION_PAYLOAD;
    return new Promise<Response>((resolve) => {
      resolvers.push(() => resolve(jsonResponse(payload)));
    });
  };
  captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock, { autoFlush: false, fetch: fetchLike });
  const ctx = fakeContext(captured);
  const sessionStart = captured.handlers.get("session_start");
  const modelSelect = captured.handlers.get("model_select");
  const turnEnd = captured.handlers.get("turn_end");
  assert.ok(sessionStart);
  assert.ok(modelSelect);
  assert.ok(turnEnd);

  await Promise.all([sessionStart({}, ctx), modelSelect({ model: ctx.model }, ctx), turnEnd({}, ctx)]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const requestCount = resolvers.length;
  for (const release of resolvers) release();
  await captured.flush();
  assert.equal(requestCount, 2, "only one budget and one subscription read are shared");
});

test("logout invalidates in-flight reads and cached account state", async () => {
  const clock = { at: 0 };
  let currentBudget = BUDGET_PAYLOAD;
  const resolvers: (() => void)[] = [];
  let captured!: Captured;
  const fetchLike: FetchLike = (url) => {
    captured.fetchCount.count += 1;
    const payload = url.endsWith("/budget") ? currentBudget : SUBSCRIPTION_PAYLOAD;
    return new Promise<Response>((resolve) => {
      resolvers.push(() => resolve(jsonResponse(payload)));
    });
  };
  captured = loadExtension(BUDGET_PAYLOAD, SUBSCRIPTION_PAYLOAD, clock, { autoFlush: false, fetch: fetchLike });
  let signedIn = true;
  const ctx = fakeContext(captured, MISTRAL_PROVIDER_ID, () => signedIn);
  const sessionStart = captured.handlers.get("session_start");
  const modelSelect = captured.handlers.get("model_select");
  const turnEnd = captured.handlers.get("turn_end");
  assert.ok(sessionStart);
  assert.ok(modelSelect);
  assert.ok(turnEnd);

  await sessionStart({}, ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  signedIn = false;
  await modelSelect({ model: ctx.model }, ctx);
  currentBudget = {
    ...BUDGET_PAYLOAD,
    vibe_budget: { ...BUDGET_PAYLOAD.vibe_budget, usage_percentage: 50 },
  };
  signedIn = true;
  await turnEnd({}, ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const requestCount = resolvers.length;
  for (const release of resolvers) release();
  await captured.flush();

  assert.equal(requestCount, 4, "the new account starts a fresh read after logout");
  assert.equal(captured.statuses.get("mistral-budget"), "Mistral plan: €128 of €255 left · resets 1 Dec");
  assert.equal(captured.notifications.length, 0, "the stale account warning is not emitted");
});
