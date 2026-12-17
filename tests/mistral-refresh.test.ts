import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import mistralSubscriptionExtension from "../extensions/mistral-subscription/index.ts";
import {
  type CatalogCache,
  type DiscoveredModel,
  type FetchLike,
  MISTRAL_DOCS_PRICING_URL,
  MISTRAL_MODELS_URL,
  readCatalogCache,
  writeCatalogCache,
} from "../src/mistral-catalog.ts";
import { MISTRAL_PROVIDER_ID } from "../src/models.ts";

const NOW = 1_797_535_200_000;
const KEY = ["placeholder", "test", "key"].join("-");
const OAUTH = { type: "oauth", access: KEY, refresh: "mistral-browser-sign-in", expires: 4_102_444_800_000 };

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<void>;
type Harness = {
  runtime: ModelRuntime;
  handlers: Map<string, Handler>;
  ctx: ExtensionContext;
  agentDir: string;
  clock: { at: number };
  flush: () => Promise<void>;
};

type HarnessOptions = {
  credentials?: Record<string, unknown>;
  clock?: { at: number };
  autoFlush?: boolean;
};

async function withHarness<T>(
  cache: CatalogCache,
  fetchLike: FetchLike,
  run: (harness: Harness) => Promise<T>,
  options: HarnessOptions = {},
): Promise<T> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-mistral-refresh-"));
  const clock = options.clock ?? { at: NOW };
  try {
    await writeFile(join(agentDir, "auth.json"), JSON.stringify(options.credentials ?? { mistral: OAUTH }));
    writeCatalogCache(agentDir, cache);
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      catalogBaseUrl: "http://127.0.0.1:9",
      refreshOnCreate: false,
    });
    const handlers = new Map<string, Handler>();
    const pending: Promise<void>[] = [];
    const flush = async () => {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    };
    mistralSubscriptionExtension(
      {
        registerProvider: (id: string, config: Parameters<ModelRuntime["registerProvider"]>[1]) =>
          runtime.registerProvider(id, config),
        registerCommand: () => {},
        on: (event: string, handler: Handler) =>
          handlers.set(event, async (event, ctx) => {
            await handler(event, ctx);
            if (options.autoFlush ?? true) await flush();
          }),
      } as unknown as ExtensionAPI,
      {
        agentDir,
        fetch: fetchLike,
        now: () => clock.at,
        schedule: (task) => {
          const promise = Promise.resolve().then(task);
          pending.push(promise);
          void promise.catch(() => {});
        },
      },
    );
    await runtime.refresh({ allowNetwork: false });
    const ctx = {
      model: runtime.getModels().find((model) => model.provider === MISTRAL_PROVIDER_ID),
      modelRegistry: {
        getAll: () => [...runtime.getModels()],
        isUsingOAuth: (model: Model<Api>) => runtime.isUsingOAuth(model.provider),
        getApiKeyForProvider: async (provider: string) => (await runtime.getAuth(provider))?.auth.apiKey,
      },
      hasUI: false,
      ui: { notify: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext;
    return await run({ runtime, handlers, ctx, agentDir, clock, flush });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

function discovered(id: string): DiscoveredModel {
  return {
    id,
    name: id,
    api: "mistral-conversations",
    provider: MISTRAL_PROVIDER_ID,
    baseUrl: "https://api.mistral.ai",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000,
    maxTokens: 100,
  };
}

function apiEntry(id: string) {
  return {
    id,
    name: id,
    description: "",
    capabilities: { completion_chat: true, reasoning: false, vision: false },
    max_context_length: 1_000,
    reasoning_efforts: [],
    aliases: [],
    deprecation: null,
  };
}

async function startSession(handlers: Map<string, Handler>, ctx: ExtensionContext): Promise<void> {
  const sessionStart = handlers.get("session_start");
  assert.ok(sessionStart);
  const previousOffline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  try {
    await sessionStart({}, ctx);
  } finally {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
  }
}

async function endTurn(handlers: Map<string, Handler>, ctx: ExtensionContext): Promise<void> {
  const turnEnd = handlers.get("turn_end");
  assert.ok(turnEnd);
  const previousOffline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  try {
    await turnEnd({}, ctx);
  } finally {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
  }
}

test("a catalog refresh preserves earlier discoveries in memory and on disk", async () => {
  const oldId = "eval-old-model";
  const newId = "eval-new-model";
  const cache: CatalogCache = { version: 1, fetchedAt: 1, models: [discovered(oldId)], euroPrices: {} };
  const fetchLike: FetchLike = async (url) => {
    if (url === MISTRAL_MODELS_URL) return Response.json({ data: [apiEntry(oldId), apiEntry(newId)] });
    return new Response("not found", { status: 404 });
  };

  await withHarness(cache, fetchLike, async ({ runtime, handlers, ctx, agentDir }) => {
    const ids = () =>
      runtime
        .getModels()
        .filter((model) => model.provider === MISTRAL_PROVIDER_ID)
        .map((model) => model.id);
    assert.ok(ids().includes(oldId), "the cached model is visible before refresh");
    await startSession(handlers, ctx);
    await runtime.refresh({ allowNetwork: false });

    assert.ok(ids().includes(oldId), "the previous discovery survives refresh");
    assert.ok(ids().includes(newId), "the new discovery is added");
    const stored = readCatalogCache(agentDir);
    assert.deepEqual(new Set(stored?.models.map((model) => model.id)), new Set([oldId, newId]));
  });
});

test("a transient docs failure leaves the previous cache untouched", async () => {
  const oldId = "eval-old-model";
  const previous = {
    ...discovered(oldId),
    maxTokens: 777,
    cost: { input: 1.25, output: 2.5, cacheRead: 0.5, cacheWrite: 0 },
  };
  const cache: CatalogCache = {
    version: 1,
    fetchedAt: 1,
    models: [previous],
    euroPrices: { [oldId]: { input: 1, cacheRead: 0.5, output: 2 } },
  };
  const fetchLike: FetchLike = async (url) => {
    if (url === MISTRAL_MODELS_URL) return Response.json({ data: [apiEntry(oldId)] });
    if (url === MISTRAL_DOCS_PRICING_URL) return new Response("unavailable", { status: 500 });
    return new Response("not found", { status: 404 });
  };

  await withHarness(cache, fetchLike, async ({ handlers, ctx, agentDir }) => {
    await startSession(handlers, ctx);
    const stored = readCatalogCache(agentDir);
    assert.equal(stored?.fetchedAt, 1, "a failed refresh does not become fresh");
    assert.equal(stored?.models[0]?.maxTokens, 777, "the previous output limit is retained");
    assert.deepEqual(stored?.models[0]?.cost, previous.cost);
    assert.deepEqual(stored?.euroPrices, cache.euroPrices);
  });
});

test("a fresh catalog cache makes no network request", async () => {
  const calls: string[] = [];
  const cache: CatalogCache = { version: 1, fetchedAt: NOW, models: [discovered("cached-model")], euroPrices: {} };
  const fetchLike: FetchLike = async (url) => {
    calls.push(url);
    return new Response("unexpected", { status: 500 });
  };
  await withHarness(cache, fetchLike, async ({ handlers, ctx }) => {
    await startSession(handlers, ctx);
    assert.deepEqual(calls, []);
  });
});

test("failed catalog reads back off before retrying", async () => {
  const clock = { at: NOW };
  let calls = 0;
  const cache: CatalogCache = { version: 1, fetchedAt: 1, models: [discovered("cached-model")], euroPrices: {} };
  const fetchLike: FetchLike = async () => {
    calls += 1;
    return new Response("unavailable", { status: 503 });
  };
  await withHarness(
    cache,
    fetchLike,
    async ({ handlers, ctx, agentDir }) => {
      await startSession(handlers, ctx);
      await startSession(handlers, ctx);
      assert.equal(calls, 1, "the failure back-off suppresses an immediate retry");
      clock.at = NOW + 5 * 60 * 1000;
      await startSession(handlers, ctx);
      assert.equal(calls, 2, "the retry window eventually expires");
      assert.equal(readCatalogCache(agentDir)?.fetchedAt, 1);
    },
    { clock },
  );
});

test("OAuth login during a session triggers discovery without a restart", async () => {
  const calls: string[] = [];
  const cache: CatalogCache = { version: 1, fetchedAt: 1, models: [], euroPrices: {} };
  const fetchLike: FetchLike = async (url) => {
    calls.push(url);
    if (url === MISTRAL_MODELS_URL) return Response.json({ data: [apiEntry("login-model")] });
    return new Response("not found", { status: 404 });
  };
  await withHarness(
    cache,
    fetchLike,
    async ({ runtime, handlers, ctx, agentDir }) => {
      await startSession(handlers, ctx);
      assert.deepEqual(calls, [], "signed-out startup does not discover");

      await writeFile(join(agentDir, "auth.json"), JSON.stringify({ mistral: OAUTH }));
      await runtime.refresh({ allowNetwork: false });
      const signedInCtx = {
        ...ctx,
        model: runtime.getModels().find((model) => model.provider === MISTRAL_PROVIDER_ID),
      } as ExtensionContext;
      await endTurn(handlers, signedInCtx);
      await runtime.refresh({ allowNetwork: false });

      assert.equal(calls.filter((url) => url === MISTRAL_MODELS_URL).length, 1);
      assert.ok(runtime.getModels().some((model) => model.id === "login-model"));
    },
    { credentials: {} },
  );
});

test("a second expired refresh preserves every earlier discovery", async () => {
  const clock = { at: NOW };
  const entries = [apiEntry("old-model"), apiEntry("new-model")];
  const cache: CatalogCache = { version: 1, fetchedAt: 1, models: [discovered("old-model")], euroPrices: {} };
  const fetchLike: FetchLike = async (url) => {
    if (url === MISTRAL_MODELS_URL) return Response.json({ data: entries });
    return new Response("not found", { status: 404 });
  };
  await withHarness(
    cache,
    fetchLike,
    async ({ runtime, handlers, ctx, agentDir }) => {
      await startSession(handlers, ctx);
      entries.push(apiEntry("third-model"));
      clock.at = NOW + 25 * 60 * 60 * 1000;
      await startSession(handlers, ctx);
      await runtime.refresh({ allowNetwork: false });

      const ids = runtime.getModels().map((model) => model.id);
      assert.ok(ids.includes("old-model"));
      assert.ok(ids.includes("new-model"));
      assert.ok(ids.includes("third-model"));
      assert.deepEqual(
        new Set(readCatalogCache(agentDir)?.models.map((model) => model.id)),
        new Set(["old-model", "new-model", "third-model"]),
      );
    },
    { clock },
  );
});

test("session_start does not wait for catalog network", async () => {
  const cache: CatalogCache = { version: 1, fetchedAt: 1, models: [], euroPrices: {} };
  let release!: (response: Response) => void;
  const fetchLike: FetchLike = () =>
    new Promise<Response>((resolve) => {
      release = resolve;
    });
  await withHarness(
    cache,
    fetchLike,
    async ({ handlers, ctx, flush }) => {
      const sessionStart = handlers.get("session_start");
      assert.ok(sessionStart);
      let settled = false;
      const event = sessionStart({}, ctx).then(() => {
        settled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const settledBeforeRelease = settled;
      assert.ok(release, "the background fetch has started");
      release(Response.json({ data: [] }));
      await event;
      await flush();
      assert.equal(settledBeforeRelease, true, "the event returned while fetch was pending");
    },
    { autoFlush: false },
  );
});

test("concurrent events share one in-flight catalog refresh", async () => {
  const cache: CatalogCache = { version: 1, fetchedAt: 1, models: [], euroPrices: {} };
  const resolvers: (() => void)[] = [];
  const fetchLike: FetchLike = (url) => {
    if (url === MISTRAL_MODELS_URL) {
      return new Promise<Response>((resolve) => {
        resolvers.push(() => resolve(Response.json({ data: [apiEntry("shared-model")] })));
      });
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  await withHarness(
    cache,
    fetchLike,
    async ({ handlers, ctx, flush }) => {
      const sessionStart = handlers.get("session_start");
      const modelSelect = handlers.get("model_select");
      const turnEnd = handlers.get("turn_end");
      assert.ok(sessionStart);
      assert.ok(modelSelect);
      assert.ok(turnEnd);
      await Promise.all([sessionStart({}, ctx), modelSelect({ model: ctx.model }, ctx), turnEnd({}, ctx)]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const requestCount = resolvers.length;
      for (const release of resolvers) release();
      await flush();
      assert.equal(requestCount, 1, "all events join the same catalog request");
    },
    { autoFlush: false },
  );
});
