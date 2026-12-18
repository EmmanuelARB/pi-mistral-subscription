import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { type ExtensionAPI, type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

import mistralSubscriptionExtension from "../extensions/mistral-subscription/index.ts";
import {
  CATALOG_CACHE_FILE,
  type CatalogCache,
  DEFAULT_MAX_TOKENS,
  type DiscoveredModel,
  defaultAgentDir,
  euroPriceFor,
  type FetchLike,
  fetchMistralCatalog,
  isFetchFresh,
  MISTRAL_DOCS_MODEL_URL,
  MISTRAL_DOCS_PRICING_URL,
  MISTRAL_MODELS_URL,
  parseCatalogEntry,
  parseDocsModelPage,
  parsePricingIndex,
  readCatalogCache,
  thinkingLevelMap,
  writeCatalogCache,
} from "../src/mistral-catalog.ts";
import { subscriptionModels, withDiscoveredModels } from "../src/mistral-overlay.ts";
import { MISTRAL_PROVIDER_ID } from "../src/models.ts";

const NOW = 1_797_535_200_000;
const KEY = ["placeholder", "test", "key"].join("-");

const apiEntry = (overrides: Record<string, unknown>) => ({
  object: "model",
  created: 1,
  owned_by: "mistralai",
  capabilities: { completion_chat: true, reasoning: false, vision: false },
  name: "Model",
  description: "",
  max_context_length: 262_144,
  max_images: 0,
  reasoning_efforts: [],
  aliases: [],
  deprecation: null,
  ...overrides,
});

const catalogPayload = {
  object: "list",
  data: [
    apiEntry({
      id: "mistral-5-nano",
      name: "Mistral 5 Nano",
      description: "Official Mistral 5 Nano model",
      capabilities: { completion_chat: true, reasoning: true, vision: true },
      max_context_length: 1_048_576,
      reasoning_efforts: ["low", "high", "max"],
      aliases: ["mistral-5-0-nano"],
    }),
    apiEntry({ id: "mistral-small-latest", name: "Mistral Small" }),
    apiEntry({ id: "mistral-code-fim-latest", capabilities: { completion_chat: false } }),
    apiEntry({ id: "mistral-legacy-2601", deprecation: "2026-01-01" }),
  ],
};

const pricingIndexMarkdown = `# Pricing

| Model | Input | Cached input | Output |
| --- | --- | --- | --- |
| [Mistral 5 Nano](/llms/models/mistral-5-nano/llms.txt) | $0.105 (0.0892€) /M Tokens | $0.0125 (0.0106€) /M Tokens | $0.3 (0.255€) /M Tokens |
| [DeepSeek V4.1 Flash 1017](/llms/models/deepseek-v4-flash-1017/llms.txt) | $0.3 (0.255€) /M Tokens | $0.007 (0.006€) /M Tokens | $1.2 (1.02€) /M Tokens |
`;

const nanoPage = `# Mistral 5 Nano

## Overview

- **Version:** \`v5.0\`
- **API model IDs:** \`mistral-5-nano\`, \`mistral-5-0-nano\`
- **Context window:** 1M tokens
- **Max output tokens:** 256K tokens

## Pricing

| Type | USD | EUR | Unit |
| --- | --- | --- | --- |
| Input | $0.105 | 0.0892€ | /M Tokens |
| Cached input | $0.0125 | 0.0106€ | /M Tokens |
| Output | $0.3 | 0.255€ | /M Tokens |
`;

const deepseekPage = `# DeepSeek V4.1 Flash 1017

- **API model IDs:** \`deepseek-v4-1-flash-1017\`
- **Max output tokens:** 128K tokens

## Pricing

| Type | USD | EUR | Unit |
| --- | --- | --- | --- |
| Input | $0.3 | 0.255€ | /M Tokens |
| Cached input | - | - | /M Tokens |
| Output | $1.2 | 1.02€ | /M Tokens |
`;

type Route = string | { status: number } | { body: string };

/** A fetch double that answers by URL and records every call. */
function stubFetch(routes: Record<string, Route>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const fetchLike = (async (url: string) => {
    calls.push(url);
    const route = routes[url];
    if (route === undefined) return new Response("not found", { status: 404 });
    if (typeof route === "string") return new Response(route, { status: 200 });
    if ("status" in route) return new Response("error", { status: route.status });
    return new Response(route.body, { status: 200 });
  }) as FetchLike & { calls: string[] };
  fetchLike.calls = calls;
  return fetchLike;
}

test("a model's thinking levels come from the API's reasoning_efforts", () => {
  assert.deepEqual(thinkingLevelMap(["none", "low", "high", "xhigh", "max"], true), {
    off: "none",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });
  assert.deepEqual(thinkingLevelMap(["low", "high", "max"], true), {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  });
  assert.equal(thinkingLevelMap(["high"], false), undefined, "a non-reasoning model gets no map");
});

test("a catalog entry is read defensively", () => {
  assert.equal(parseCatalogEntry(null), null);
  assert.equal(parseCatalogEntry({ name: "no id" }), null);
  const entry = parseCatalogEntry({ id: "weird-model", capabilities: "nope", reasoning_efforts: "low" });
  assert.ok(entry);
  assert.equal(entry.chat, false, "a missing capabilities object is not a chat model");
  assert.deepEqual(entry.efforts, []);
  assert.equal(entry.contextWindow, null);
  assert.equal(parseCatalogEntry(apiEntry({ id: "zero-context", max_context_length: 0 }))?.contextWindow, null);
  assert.equal(parseCatalogEntry(apiEntry({ id: "negative-context", max_context_length: -1 }))?.contextWindow, null);
  assert.equal(parseCatalogEntry(apiEntry({ id: "fractional-context", max_context_length: 1.5 }))?.contextWindow, null);
  assert.equal(entry.name, "weird-model");
  assert.equal(parseCatalogEntry(apiEntry({ id: "false-deprecation", deprecation: false }))?.deprecated, false);
  assert.equal(parseCatalogEntry(apiEntry({ id: "empty-deprecation", deprecation: "" }))?.deprecated, false);
  assert.equal(parseCatalogEntry(apiEntry({ id: "dated-deprecation", deprecation: "2026-01-01" }))?.deprecated, true);
});

test("a docs page yields its API IDs, output cap and both currencies", () => {
  const page = parseDocsModelPage(nanoPage);
  assert.deepEqual(page.ids, ["mistral-5-nano", "mistral-5-0-nano"]);
  assert.equal(page.maxTokens, 262_144);
  assert.deepEqual(page.usd, { input: 0.105, cacheRead: 0.0125, output: 0.3 });
  assert.deepEqual(page.eur, { input: 0.0892, cacheRead: 0.0106, output: 0.255 });

  const partial = parseDocsModelPage(deepseekPage);
  assert.equal(partial.usd, null, "an absent cached rate does not become a free rate");
  assert.equal(partial.eur, null);

  assert.deepEqual(parseDocsModelPage("# Nothing here").ids, []);
  assert.equal(parseDocsModelPage("# Nothing here").usd, null);
});

test("the pricing index maps labels to page slugs", () => {
  const index = parsePricingIndex(pricingIndexMarkdown);
  assert.equal(index.size, 2);
  const nano = index.get("mistral-5-nano");
  assert.ok(nano);
  assert.equal(nano.label, "Mistral 5 Nano");
  assert.deepEqual(nano.usd, { input: 0.105, cacheRead: 0.0125, output: 0.3 });
  assert.deepEqual(nano.eur, { input: 0.0892, cacheRead: 0.0106, output: 0.255 });
});

test("ambiguous pricing tables are rejected", () => {
  const page = parseDocsModelPage(`${nanoPage}\n${nanoPage}`);
  assert.deepEqual(page.ids, []);
  assert.equal(page.usd, null);
  assert.equal(page.eur, null);
});

test("the catalog adds only what Pi does not list, with docs metadata", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify(catalogPayload),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
    [MISTRAL_DOCS_MODEL_URL("mistral-5-nano")]: nanoPage,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(["mistral-small-latest"]), now: NOW });

  assert.ok(cache);
  assert.deepEqual(
    cache.models.map((model) => model.id),
    ["mistral-5-nano"],
    "a known id, a non-chat model and a deprecated model are all left out",
  );
  const nano = cache.models[0];
  assert.equal(nano.provider, "mistral");
  assert.equal(nano.api, "mistral-conversations");
  assert.equal(nano.baseUrl, "https://api.mistral.ai");
  assert.equal(nano.reasoning, true);
  assert.deepEqual(nano.input, ["text", "image"]);
  assert.equal(nano.contextWindow, 1_048_576);
  assert.equal(nano.maxTokens, 262_144, "the docs output cap, which the API does not publish");
  assert.deepEqual(nano.cost, { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 });
  assert.deepEqual(nano.thinkingLevelMap, thinkingLevelMap(["low", "high", "max"], true));
  assert.deepEqual(cache.euroPrices, { "mistral-5-nano": { input: 0.0892, cacheRead: 0.0106, output: 0.255 } });
  assert.equal(
    fetchLike.calls.some((url) => url.includes("mistral-small-latest")),
    false,
    "a model Pi already lists costs no docs request",
  );
});

test("a model whose ID is not its docs slug resolves through the pricing index", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      object: "list",
      data: [
        apiEntry({
          id: "deepseek-v4-1-flash-1017",
          name: "deepseek-v4-1-flash-1017",
          description: "DeepSeek V4.1 Flash 1017 with a 1M context limit",
          capabilities: { completion_chat: true, reasoning: true, vision: true },
          reasoning_efforts: ["none", "low", "high", "xhigh", "max"],
        }),
      ],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
    [MISTRAL_DOCS_MODEL_URL("deepseek-v4-flash-1017")]: deepseekPage,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.ok(cache);
  const model = cache.models[0];
  assert.equal(model.id, "deepseek-v4-1-flash-1017");
  assert.equal(model.maxTokens, 131_072, "128K from the docs page found by label");
  assert.equal(model.cost.input, 0.3);
  assert.equal(model.thinkingLevelMap?.off, "none");
});

test("the pricing index fallback uses the matched docs slug", async () => {
  const id = "deepseek-v4-1-flash-1017";
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      data: [
        apiEntry({
          id,
          name: id,
          description: "DeepSeek V4.1 Flash 1017 with a 1M context limit",
          capabilities: { completion_chat: true, reasoning: true, vision: true },
          reasoning_efforts: ["none", "low", "high", "xhigh", "max"],
        }),
      ],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.ok(cache);
  assert.deepEqual(cache.models[0].cost, { input: 0.3, cacheRead: 0.007, output: 1.2, cacheWrite: 0 });
  assert.deepEqual(cache.euroPrices[id], { input: 0.255, cacheRead: 0.006, output: 1.02 });
});

test("an undocumented model is added with the conservative defaults", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      object: "list",
      data: [apiEntry({ id: "mystery-model", name: "Mystery", max_context_length: 262_144 })],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.ok(cache);
  assert.equal(cache.models.length, 1);
  assert.equal(cache.models[0].maxTokens, DEFAULT_MAX_TOKENS);
  assert.deepEqual(cache.models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(cache.euroPrices, {});
});

test("an incompatible docs page rejects the refresh instead of being trusted", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      object: "list",
      data: [apiEntry({ id: "mismatch-model", name: "Mismatch" })],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
    // The page exists under the model's own ID but describes something else.
    [MISTRAL_DOCS_MODEL_URL("mismatch-model")]: nanoPage,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.equal(cache, null);
});

test("a label-matched page for another model is ignored without blocking discovery", async () => {
  const id = "prefix-model";
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      data: [apiEntry({ id, name: id, description: "Mistral 5 Nano derivative" })],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
    [MISTRAL_DOCS_MODEL_URL("mistral-5-nano")]: nanoPage,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.ok(cache);
  assert.deepEqual(
    cache.models.map((model) => model.id),
    [id],
  );
  assert.deepEqual(cache.models[0].cost, { input: 0, cacheRead: 0, output: 0, cacheWrite: 0 });
  assert.deepEqual(cache.euroPrices, {}, "the sibling model's rates are not reused");
});

test("a failing catalog read keeps the caller's catalog", async () => {
  for (const route of [{ status: 401 }, { status: 500 }, { body: "not json" }, { body: '{"data":"nope"}' }]) {
    const fetchLike = stubFetch({ [MISTRAL_MODELS_URL]: route });
    assert.equal(await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW }), null);
  }
  const throwing = (async () => {
    throw new Error("network down");
  }) as unknown as FetchLike;
  assert.equal(await fetchMistralCatalog(throwing, KEY, { knownIds: new Set(), now: NOW }), null);
});

test("empty and schema-incompatible catalog responses reject the refresh", async () => {
  const responses = [
    { data: [] },
    { data: [{ id: "schema-change", capabilities: { completion_chat: "yes" } }] },
    { data: [apiEntry({ id: "embedding-only", capabilities: { completion_chat: false } })] },
  ];
  for (const response of responses) {
    const fetchLike = stubFetch({ [MISTRAL_MODELS_URL]: JSON.stringify(response) });
    assert.equal(await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW }), null);
  }
});

test("transient documentation failures reject the refresh", async () => {
  const catalog = JSON.stringify({ data: [apiEntry({ id: "mystery-model" })] });
  const cases: Record<string, Route>[] = [
    {
      [MISTRAL_MODELS_URL]: catalog,
      [MISTRAL_DOCS_PRICING_URL]: { status: 500 },
    },
    {
      [MISTRAL_MODELS_URL]: catalog,
      [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
      [MISTRAL_DOCS_MODEL_URL("mystery-model")]: { status: 503 },
    },
    {
      [MISTRAL_MODELS_URL]: catalog,
      [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
      [MISTRAL_DOCS_MODEL_URL("mystery-model")]: "<html>not a model page</html>",
    },
  ];
  for (const routes of cases) {
    const fetchLike = stubFetch(routes);
    assert.equal(await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW }), null);
  }
});

test("all catalog groups are refreshed beyond the old batch limit", async () => {
  const ids = Array.from({ length: 41 }, (_, index) => `model-${index}`);
  const entries = ids.map((id) => apiEntry({ id }));
  const fetchLike = stubFetch({ [MISTRAL_MODELS_URL]: JSON.stringify({ data: entries }) });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.ok(cache);
  assert.equal(cache.models.length, 41);
  assert.deepEqual(new Set(cache.models.map((model) => model.id)), new Set(ids));
  assert.equal(fetchLike.calls.filter((url) => url.includes("/llms/models/")).length, 41);
});

test("an empty delta is a successful read", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({ object: "list", data: [apiEntry({ id: "mistral-small-latest" })] }),
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(["mistral-small-latest"]), now: NOW });

  assert.deepEqual(cache, { version: 1, fetchedAt: NOW, models: [], euroPrices: {} });
});

test("a model served under several names is added once, under its documented name", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      object: "list",
      data: [
        apiEntry({
          id: "mistral-5-nano",
          name: "mistral-5-nano",
          capabilities: { completion_chat: true, reasoning: true, vision: true },
          reasoning_efforts: ["low", "high", "max"],
          aliases: ["mistral-5-0-nano"],
        }),
        apiEntry({
          id: "mistral-5-0-nano",
          name: "mistral-5-nano",
          capabilities: { completion_chat: true, reasoning: true, vision: true },
          reasoning_efforts: ["low", "high", "max"],
          aliases: ["mistral-5-nano"],
        }),
      ],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
    [MISTRAL_DOCS_MODEL_URL("mistral-5-nano")]: nanoPage,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });

  assert.ok(cache);
  assert.deepEqual(
    cache.models.map((model) => model.id),
    ["mistral-5-nano"],
    "the pinned twin is not a second entry, and the docs page picks the name",
  );
});

test("a model Pi already lists under one of its names is left alone", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      object: "list",
      data: [
        apiEntry({ id: "mistral-small-latest", aliases: ["mistral-small-2603", "magistral-small-latest"] }),
        apiEntry({ id: "magistral-small-latest", aliases: ["mistral-small-latest", "mistral-small-2603"] }),
      ],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, {
    knownIds: new Set(["mistral-small-2603"]),
    now: NOW,
  });

  assert.deepEqual(cache?.models, [], "the alias group is already covered");
  assert.equal(
    fetchLike.calls.some((url) => url.includes("/llms/models/")),
    false,
    "a covered group costs no docs request",
  );
});

test("a group the sign-in hid is never re-added", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      object: "list",
      data: [apiEntry({ id: "pixtral-large-latest", aliases: ["pixtral-large-2411"] })],
    }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, {
    knownIds: new Set(),
    excludedIds: new Set(["pixtral-large-latest"]),
    now: NOW,
  });

  assert.deepEqual(cache?.models, []);
});

test("the cache round-trips, rejects junk and expires after a day", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-cache-"));
  try {
    assert.equal(readCatalogCache(dir), null, "no cache file yet");
    const cache: CatalogCache = {
      version: 1,
      fetchedAt: NOW,
      models: [
        {
          id: "mistral-5-nano",
          name: "Mistral 5 Nano",
          api: "mistral-conversations",
          provider: "mistral",
          baseUrl: "https://api.mistral.ai",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1_048_576,
          maxTokens: 262_144,
        },
      ],
      euroPrices: { "mistral-5-nano": { input: 0.0892, cacheRead: 0.0106, output: 0.255 } },
    };
    writeCatalogCache(dir, cache);
    assert.deepEqual(readCatalogCache(dir), cache);

    await writeFile(join(dir, "mistral-catalog-cache.json"), "{not json");
    assert.equal(readCatalogCache(dir), null);
    await writeFile(
      join(dir, "mistral-catalog-cache.json"),
      JSON.stringify({ version: 2, fetchedAt: NOW, models: [] }),
    );
    assert.equal(readCatalogCache(dir), null, "an unknown version is ignored");

    const validModel = cache.models[0];
    const invalidModels = [
      { ...validModel, baseUrl: "https://example.com" },
      { ...validModel, api: "another-api" },
      { ...validModel, contextWindow: 0 },
      { ...validModel, maxTokens: validModel.contextWindow + 1 },
      { ...validModel, cost: { ...validModel.cost, input: -1 } },
      { ...validModel, headers: { "x-test": "unexpected" } },
    ];
    for (const model of invalidModels) {
      await writeFile(join(dir, "mistral-catalog-cache.json"), JSON.stringify({ ...cache, models: [model] }));
      assert.equal(readCatalogCache(dir), null, `unsafe model is rejected: ${JSON.stringify(model)}`);
    }
    await writeFile(
      join(dir, "mistral-catalog-cache.json"),
      JSON.stringify({ ...cache, models: [validModel, { ...validModel, id: "bad", baseUrl: "https://example.com" }] }),
    );
    assert.equal(readCatalogCache(dir), null, "one bad entry invalidates the whole cache");
    await writeFile(
      join(dir, "mistral-catalog-cache.json"),
      JSON.stringify({ ...cache, euroPrices: { bad: { input: -1, cacheRead: 0, output: 1 } } }),
    );
    assert.equal(readCatalogCache(dir), null, "negative prices are rejected");

    assert.equal(isFetchFresh(NOW, NOW), true);
    assert.equal(isFetchFresh(NOW, NOW + 23 * 60 * 60 * 1000), true);
    assert.equal(isFetchFresh(NOW, NOW + 25 * 60 * 60 * 1000), false);
    assert.equal(isFetchFresh(0, NOW), false, "never fetched");
    assert.equal(isFetchFresh(NOW, NOW - 1), false, "a future timestamp is not fresh");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the default agent directory mirrors Pi's environment handling", () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "~/pi-agent";
    assert.equal(defaultAgentDir(), join(homedir(), "pi-agent"));
    process.env.PI_CODING_AGENT_DIR = "";
    assert.equal(defaultAgentDir(), join(homedir(), ".pi", "agent"));
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("euro rates are only reported when they are usable", () => {
  const prices = { "mistral-5-nano": { input: 0.0892, cacheRead: 0.0106, output: 0.255 } };
  assert.deepEqual(euroPriceFor(prices, "mistral-5-nano"), prices["mistral-5-nano"]);
  assert.equal(euroPriceFor(prices, "mistral-large-4"), null);
  assert.equal(euroPriceFor({ zero: { input: 0, cacheRead: 0, output: 0 } }, "zero"), null);
});

const discovered = (id: string): DiscoveredModel => ({
  id,
  name: id,
  api: "mistral-conversations",
  provider: "mistral",
  baseUrl: "https://api.mistral.ai",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000,
  maxTokens: 100,
});

const model = (id: string): Model<Api> =>
  ({
    id,
    name: id,
    api: "mistral-conversations",
    provider: "mistral",
    baseUrl: "https://api.mistral.ai",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000,
    maxTokens: 100,
  }) as Model<Api>;

test("documentation output caps are clamped and the result round-trips", async () => {
  const id = "limited-model";
  const page = `# Limited\n- **API model IDs:** \`${id}\`\n- **Max output tokens:** 256K tokens\n`;
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({ data: [apiEntry({ id, max_context_length: 1024 })] }),
    [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
    [MISTRAL_DOCS_MODEL_URL(id)]: page,
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });
  assert.ok(cache);
  assert.equal(cache.models[0].contextWindow, 1024);
  assert.equal(cache.models[0].maxTokens, 1024);

  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-limits-"));
  try {
    writeCatalogCache(dir, cache);
    assert.deepEqual(readCatalogCache(dir), cache);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("models without a valid API context are skipped without invalid cache writes", async () => {
  const fetchLike = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({
      data: [
        apiEntry({ id: "valid-context", max_context_length: 1000 }),
        apiEntry({ id: "missing-context", max_context_length: null }),
      ],
    }),
  });
  const cache = await fetchMistralCatalog(fetchLike, KEY, { knownIds: new Set(), now: NOW });
  assert.ok(cache);
  assert.deepEqual(
    cache.models.map((model) => model.id),
    ["valid-context"],
  );

  const onlyInvalid = stubFetch({
    [MISTRAL_MODELS_URL]: JSON.stringify({ data: [apiEntry({ id: "missing-context", max_context_length: null })] }),
  });
  assert.equal(await fetchMistralCatalog(onlyInvalid, KEY, { knownIds: new Set(), now: NOW }), null);
});

test("cache writes reject invalid models before creating a file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-invalid-write-"));
  try {
    const invalid = { ...discovered("invalid"), maxTokens: 1001 };
    writeCatalogCache(dir, { version: 1, fetchedAt: NOW, models: [invalid], euroPrices: {} });
    await assert.rejects(readFile(join(dir, CATALOG_CACHE_FILE), "utf8"), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("discovered models are appended, never substituting or resurrecting", () => {
  const catalog = [model("mistral-large-4"), model("mistral-medium-latest")];
  const merged = withDiscoveredModels(catalog, [
    discovered("mistral-5-nano"),
    discovered("mistral-large-4"),
    discovered("mistral-nemo"),
  ]);

  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["mistral-large-4", "mistral-medium-latest", "mistral-5-nano"],
    "a hidden ID never comes back and an existing ID keeps Pi's entry",
  );
  assert.equal(merged[0], catalog[0], "Pi's metadata object is preserved");
  assert.deepEqual(subscriptionOnly(catalog), withDiscoveredModels(catalog, []), "no discovery changes nothing");
});

function subscriptionOnly(models: Model<Api>[]): Model<Api>[] {
  return withDiscoveredModels(models, []);
}

async function withRuntime<T>(
  credentials: Record<string, unknown>,
  cache: CatalogCache | null,
  run: (runtime: ModelRuntime) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-catalog-"));
  try {
    await writeFile(join(dir, "auth.json"), JSON.stringify(credentials));
    if (cache) writeCatalogCache(dir, cache);
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
      catalogBaseUrl: "http://127.0.0.1:9",
      refreshOnCreate: false,
    });
    mistralSubscriptionExtension(
      {
        registerProvider: (id: string, config: Parameters<ModelRuntime["registerProvider"]>[1]) =>
          runtime.registerProvider(id, config),
        registerCommand: () => {},
        on: () => {},
      } as unknown as ExtensionAPI,
      {
        agentDir: dir,
        // No test may reach the network: the catalog read must fail cleanly.
        fetch: (async () => new Response("offline", { status: 503 })) as FetchLike,
      },
    );
    // Registering schedules Pi's own refresh; wait for the credential to be
    // composed so the list asserted on is the settled one.
    for (let attempt = 0; attempt < 50 && !runtime.isUsingSubscription("mistral"); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await runtime.refresh({ allowNetwork: false });
    return await run(runtime);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const oauth = { type: "oauth", access: KEY, refresh: "mistral-browser-sign-in", expires: 4_102_444_800_000 };

const cacheWith = (models: DiscoveredModel[]): CatalogCache => ({
  version: 1,
  fetchedAt: NOW,
  models,
  euroPrices: {},
});

test("provider registration synchronously seeds built-ins and cached discoveries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-early-catalog-"));
  try {
    writeCatalogCache(dir, cacheWith([discovered("mistral-5-nano")]));
    let models: readonly { id: string }[] | undefined;
    mistralSubscriptionExtension(
      {
        registerProvider: (id: string, config: Parameters<ModelRuntime["registerProvider"]>[1]) => {
          if (id === MISTRAL_PROVIDER_ID) models = config.models;
        },
        registerCommand: () => {},
        on: () => {},
      } as unknown as ExtensionAPI,
      {
        agentDir: dir,
        fetch: async () => {
          throw new Error("unexpected network request");
        },
      },
    );

    assert.ok(models);
    const builtInIds = subscriptionModels(getBuiltinModels(MISTRAL_PROVIDER_ID)).map((model) => model.id);
    assert.deepEqual(
      models.map((model) => model.id),
      [...builtInIds, "mistral-5-nano"],
      "the synchronous overlay replaces Pi's list, so it must contain the whole visible base plus discoveries",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a signed-in session sees the cached models the API served", async () => {
  await withRuntime({ mistral: oauth }, cacheWith([discovered("mistral-5-nano")]), async (runtime) => {
    const ids = runtime.getModels("mistral").map((entry) => entry.id);
    assert.ok(ids.includes("mistral-5-nano"));
    assert.equal(ids.includes("mistral-nemo"), false, "the sign-in overlay still wins");
  });
});

test("API-key use includes cached discoveries in the static overlay", async () => {
  const credentials = { mistral: { type: "api_key", key: KEY } };
  const withoutCache = await withRuntime(credentials, null, async (runtime) =>
    runtime.getModels("mistral").map((entry) => entry.id),
  );
  const withCache = await withRuntime(credentials, cacheWith([discovered("mistral-5-nano")]), async (runtime) =>
    runtime.getModels("mistral").map((entry) => entry.id),
  );

  assert.ok(withoutCache.length > 0);
  assert.deepEqual(withCache, [...withoutCache, "mistral-5-nano"]);
});

test("a hidden ID in the cache cannot come back", async () => {
  await withRuntime(
    { mistral: oauth },
    cacheWith([discovered("mistral-nemo"), discovered("mistral-5-nano")]),
    async (runtime) => {
      const ids = runtime.getModels("mistral").map((entry) => entry.id);
      assert.equal(ids.includes("mistral-nemo"), false);
      assert.ok(ids.includes("mistral-5-nano"));
    },
  );
});

type FilteredCatalogHarness = {
  dir: string;
  runtime: ModelRuntime;
  registry: ModelRegistry;
  startSession: () => Promise<void>;
};

/** A real provider runtime with the same empty model overlay as the enabled-models filter. */
async function withFilteredCatalogRuntime<T>(
  fetchLike: FetchLike,
  run: (harness: FilteredCatalogHarness) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-filtered-catalog-"));
  const previousOffline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  try {
    await writeFile(join(dir, "auth.json"), JSON.stringify({ mistral: oauth }));
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
      catalogBaseUrl: "http://127.0.0.1:9",
      refreshOnCreate: false,
    });
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void | Promise<void>>();
    const pending: Promise<void>[] = [];
    const flush = async () => {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    };
    mistralSubscriptionExtension(
      {
        registerProvider: (id: string, config: Parameters<ModelRuntime["registerProvider"]>[1]) =>
          runtime.registerProvider(id, config),
        registerCommand: () => {},
        on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>) => {
          handlers.set(event, handler);
        },
      } as unknown as ExtensionAPI,
      {
        agentDir: dir,
        fetch: fetchLike,
        now: () => NOW,
        schedule: (task) => {
          const promise = Promise.resolve().then(task);
          pending.push(promise);
          void promise.catch(() => {});
        },
      },
    );
    runtime.registerProvider(MISTRAL_PROVIDER_ID, { models: [], refreshModels: async () => [] });

    const registry = new ModelRegistry(runtime);
    const provider = { provider: MISTRAL_PROVIDER_ID } as Model<Api>;
    for (let attempt = 0; attempt < 50 && !registry.isUsingOAuth(provider); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await runtime.refresh({ allowNetwork: false });
    assert.equal(registry.isUsingOAuth(provider), true, "OAuth survives an empty provider model list");
    assert.deepEqual(
      registry.getAll().filter((entry) => entry.provider === MISTRAL_PROVIDER_ID),
      [],
      "the filter hides every built-in mistral model",
    );

    const ctx = {
      hasUI: false,
      model: undefined,
      modelRegistry: registry,
      ui: { notify: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext;
    const startSession = async () => {
      const handler = handlers.get("session_start");
      assert.ok(handler);
      await handler({ type: "session_start", reason: "startup" }, ctx);
      await flush();
      // Provider re-registration schedules a refresh; settle it before reading
      // the composed catalog, as Pi does after the event handlers finish.
      await runtime.refresh({ allowNetwork: false });
    };
    return await run({ dir, runtime, registry, startSession });
  } finally {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
    await rm(dir, { recursive: true, force: true });
  }
}

const discoveryRoutes = {
  [MISTRAL_MODELS_URL]: JSON.stringify(catalogPayload),
  [MISTRAL_DOCS_PRICING_URL]: pricingIndexMarkdown,
  [MISTRAL_DOCS_MODEL_URL("mistral-5-nano")]: nanoPage,
};

test("session_start discovers and caches models when filtering hides every mistral model", async () => {
  const fetchLike = stubFetch(discoveryRoutes);
  await withFilteredCatalogRuntime(fetchLike, async ({ dir, startSession }) => {
    await startSession();

    assert.ok(fetchLike.calls.includes(MISTRAL_MODELS_URL), "the OAuth catalog read still runs");
    const cache = readCatalogCache(dir);
    assert.deepEqual(
      cache?.models.map((entry) => entry.id),
      ["mistral-5-nano"],
    );
    assert.equal(cache?.fetchedAt, NOW);
  });
});

test("discovery uses Pi's built-in catalog, not the filtered modifyModels input", async () => {
  const fetchLike = stubFetch(discoveryRoutes);
  await withFilteredCatalogRuntime(fetchLike, async ({ dir, runtime, startSession }) => {
    await startSession();

    assert.deepEqual(
      readCatalogCache(dir)?.models.map((entry) => entry.id),
      ["mistral-5-nano"],
      "mistral-small-latest is known to Pi even though the filter hid it",
    );
    assert.deepEqual(
      runtime.getModels(MISTRAL_PROVIDER_ID).map((entry) => entry.id),
      ["mistral-5-nano"],
      "modifyModels appends only the delta after the empty extension overlay",
    );
    assert.equal(
      fetchLike.calls.some((url) => url.includes("mistral-small-latest")),
      false,
      "a built-in model hidden by the filter costs no docs request",
    );
  });
});
