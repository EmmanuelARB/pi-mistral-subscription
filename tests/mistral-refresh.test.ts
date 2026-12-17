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
};

async function withHarness<T>(
  cache: CatalogCache,
  fetchLike: FetchLike,
  run: (harness: Harness) => Promise<T>,
): Promise<T> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-mistral-refresh-"));
  try {
    await writeFile(join(agentDir, "auth.json"), JSON.stringify({ mistral: OAUTH }));
    writeCatalogCache(agentDir, cache);
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      catalogBaseUrl: "http://127.0.0.1:9",
      refreshOnCreate: false,
    });
    const handlers = new Map<string, Handler>();
    mistralSubscriptionExtension(
      {
        registerProvider: (id: string, config: Parameters<ModelRuntime["registerProvider"]>[1]) =>
          runtime.registerProvider(id, config),
        registerCommand: () => {},
        on: (event: string, handler: Handler) => handlers.set(event, handler),
      } as unknown as ExtensionAPI,
      { agentDir, fetch: fetchLike, now: () => NOW },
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
    return await run({ runtime, handlers, ctx, agentDir });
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
