import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { type Model, normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";

import mistralSubscriptionExtension from "../extensions/mistral-subscription/index.ts";
import { writeCatalogCache } from "../src/mistral-catalog.ts";
import { mistralTransport } from "../src/mistral-transport.ts";
import { MISTRAL_PROVIDER_ID, MISTRAL_SUBSCRIPTION_PROVIDER_ID, MODELS } from "../src/models.ts";

let TEST_AGENT_DIR = "";
let fetchCalls: string[] = [];

beforeEach(() => {
  TEST_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-mistral-transport-"));
  fetchCalls = [];
});

afterEach(() => {
  rmSync(TEST_AGENT_DIR, { recursive: true, force: true });
});

const ATTRIBUTION_METADATA = { call_type: "main_call", call_source: "vibe_code", host_kind: "local" };

async function requestPayload(
  streamSimple: NonNullable<ProviderConfig["streamSimple"]>,
  provider: string,
  options?: SimpleStreamOptions,
): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> | undefined;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    payload = JSON.parse(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'data: {"id":"test","object":"chat.completion.chunk","created":0,"model":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const config = MODELS.find((model) => model.id === "mistral-medium-3.5");
    assert.ok(config, "mistral-medium-3.5 is registered");
    const model = {
      ...config,
      api: "mistral-conversations",
      compat: undefined,
      provider,
      baseUrl: `http://127.0.0.1:${address.port}`,
    } as unknown as Model<"mistral-conversations">;
    const context = normalizeContext({
      systemPrompt: "You are running a connectivity test.",
      messages: [{ role: "user", content: "Hello", timestamp: 0 }],
    });
    const result = await streamSimple(model, context, {
      apiKey: "placeholder-test-key",
      ...options,
    }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.ok(payload, "request reached the local test server");
    return payload;
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function registerExtension(): {
  registrations: Map<string, ProviderConfig>;
  handlers: Map<string, (event: unknown, ctx: unknown) => Promise<void>>;
} {
  const registrations = new Map<string, ProviderConfig>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const pending: Promise<void>[] = [];
  const flush = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };
  // Transport tests assert that extension events stay offline; discovery has
  // its own hermetic catalog suites.
  writeCatalogCache(TEST_AGENT_DIR, { version: 1, fetchedAt: Date.now(), models: [], euroPrices: {} });
  mistralSubscriptionExtension(
    {
      registerProvider: (id: string, config: ProviderConfig) => registrations.set(id, config),
      registerCommand: () => {},
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) =>
        handlers.set(event, async (event, ctx) => {
          await handler(event, ctx);
          await flush();
          assert.deepEqual(fetchCalls, [], "extension events must not reach the network in this harness");
        }),
    } as unknown as ExtensionAPI,
    {
      agentDir: TEST_AGENT_DIR,
      fetch: async (url) => {
        fetchCalls.push(url);
        throw new Error(`unexpected network request: ${url}`);
      },
      schedule: (task) => {
        const promise = Promise.resolve().then(task);
        pending.push(promise);
        void promise.catch(() => {});
      },
    },
  );
  return { registrations, handlers };
}

function fakeContext(signedIn: boolean | (() => boolean), provider = MISTRAL_PROVIDER_ID): ExtensionContext {
  const isSignedIn = typeof signedIn === "function" ? signedIn : () => signedIn;
  return {
    model: { provider, id: "mistral-medium-3.5" },
    modelRegistry: {
      getAll: () => [],
      isUsingOAuth: isSignedIn,
      getApiKeyForProvider: async () => "placeholder-test-key",
    },
    ui: { notify: () => {} },
  } as unknown as ExtensionContext;
}

test("an admitted model carries the plan-attribution metadata", async () => {
  const streamSimple = mistralTransport(() => true);
  const payload = await requestPayload(streamSimple, MISTRAL_PROVIDER_ID);
  assert.deepEqual(payload.metadata, ATTRIBUTION_METADATA);
});

test("a rejected model goes out exactly as Pi ships it", async () => {
  const streamSimple = mistralTransport(() => false);
  const payload = await requestPayload(streamSimple, MISTRAL_PROVIDER_ID);
  assert.equal(payload.metadata, undefined);
});

test("native provider resolution is lazy", () => {
  let loads = 0;
  const streamSimple = mistralTransport(
    () => true,
    () => {
      loads += 1;
      throw new Error("native provider missing");
    },
  );
  assert.equal(loads, 0, "registering the transport does not resolve Pi's provider");

  const config = MODELS.find((model) => model.id === "mistral-medium-3.5");
  assert.ok(config);
  const model = {
    ...config,
    api: "mistral-conversations",
    compat: undefined,
    provider: MISTRAL_PROVIDER_ID,
    baseUrl: "http://127.0.0.1:9",
  } as unknown as Model<"mistral-conversations">;
  const context = normalizeContext({
    systemPrompt: "test",
    messages: [{ role: "user", content: "Hello", timestamp: 0 }],
  });
  assert.throws(() => streamSimple(model, context, { apiKey: "placeholder-test-key" }), /native provider missing/);
  assert.equal(loads, 1);
});

test("Pi's own payload hook runs first and its replacement keeps the metadata", async () => {
  let hookCalled = false;
  const streamSimple = mistralTransport(() => true);
  const payload = await requestPayload(streamSimple, MISTRAL_PROVIDER_ID, {
    temperature: 0.2,
    onPayload: async (value, model) => {
      hookCalled = true;
      assert.equal(model.id, "mistral-medium-3.5");
      const original = value as Record<string, unknown>;
      return { ...original, temperature: 0.3, metadata: { session_id: "kept" } };
    },
  });
  assert.ok(hookCalled);
  assert.equal(payload.temperature, 0.3);
  assert.deepEqual(payload.metadata, { session_id: "kept", ...ATTRIBUTION_METADATA });
});

test("an undefined payload-hook result preserves the original payload", async () => {
  const streamSimple = mistralTransport(() => true);
  const payload = await requestPayload(streamSimple, MISTRAL_PROVIDER_ID, {
    onPayload: async () => undefined,
  });
  assert.equal(payload.model, "mistral-medium-3.5");
  assert.deepEqual(payload.metadata, ATTRIBUTION_METADATA);
});

test("raw Mistral reasoning options use the native raw stream", async () => {
  const streamSimple = mistralTransport(() => false);
  const payload = await requestPayload(streamSimple, MISTRAL_PROVIDER_ID, {
    reasoningEffort: "low",
    promptMode: "reasoning",
  } as unknown as SimpleStreamOptions);
  assert.equal(payload.reasoning_effort, "low");
  assert.equal(payload.prompt_mode, "reasoning");
  assert.equal(payload.metadata, undefined);
});

test("raw stream attribution preserves the raw reasoning options", async () => {
  const streamSimple = mistralTransport(() => true);
  const payload = await requestPayload(streamSimple, MISTRAL_PROVIDER_ID, {
    reasoningEffort: "low",
    promptMode: "reasoning",
  } as unknown as SimpleStreamOptions);
  assert.equal(payload.reasoning_effort, "low");
  assert.equal(payload.prompt_mode, "reasoning");
  assert.deepEqual(payload.metadata, ATTRIBUTION_METADATA);
});

test("the extension rechecks sign-in for every request", async () => {
  const { registrations, handlers } = registerExtension();
  const sessionStart = handlers.get("session_start");
  assert.ok(sessionStart, "session_start is handled");
  const mistral = registrations.get(MISTRAL_PROVIDER_ID)?.streamSimple;
  assert.ok(mistral, "the built-in provider streams through the extension transport");
  let signedIn = true;
  const context = fakeContext(() => signedIn);

  await sessionStart({}, context);
  assert.deepEqual((await requestPayload(mistral, MISTRAL_PROVIDER_ID)).metadata, ATTRIBUTION_METADATA);

  signedIn = false;
  assert.equal(
    (await requestPayload(mistral, MISTRAL_PROVIDER_ID)).metadata,
    undefined,
    "logout needs no model_select event",
  );

  signedIn = true;
  assert.deepEqual(
    (await requestPayload(mistral, MISTRAL_PROVIDER_ID)).metadata,
    ATTRIBUTION_METADATA,
    "login needs no model_select event either",
  );
});

test("an explicit API-key override is not attributed", async () => {
  const { registrations, handlers } = registerExtension();
  await handlers.get("session_start")?.({}, fakeContext(true));
  const mistral = registrations.get(MISTRAL_PROVIDER_ID)?.streamSimple;
  assert.ok(mistral);
  const payload = await requestPayload(mistral, MISTRAL_PROVIDER_ID, { apiKey: "different-test-key" });
  assert.equal(payload.metadata, undefined);
});

test("the deprecated provider follows its own sign-in state", async () => {
  const { registrations, handlers } = registerExtension();
  const sessionStart = handlers.get("session_start");
  const deprecated = registrations.get(MISTRAL_SUBSCRIPTION_PROVIDER_ID)?.streamSimple;
  assert.ok(sessionStart);
  assert.ok(deprecated, "the deprecated provider streams through the extension transport");

  await sessionStart({}, fakeContext(true, MISTRAL_SUBSCRIPTION_PROVIDER_ID));
  assert.deepEqual((await requestPayload(deprecated, MISTRAL_SUBSCRIPTION_PROVIDER_ID)).metadata, ATTRIBUTION_METADATA);

  await sessionStart({}, fakeContext(false, MISTRAL_SUBSCRIPTION_PROVIDER_ID));
  assert.equal((await requestPayload(deprecated, MISTRAL_SUBSCRIPTION_PROVIDER_ID)).metadata, undefined);
});

test("both registrations declare the api their transport replaces", () => {
  const { registrations } = registerExtension();
  for (const id of [MISTRAL_PROVIDER_ID, MISTRAL_SUBSCRIPTION_PROVIDER_ID]) {
    const config = registrations.get(id);
    assert.ok(config, `${id} is registered`);
    assert.equal(config.api, "mistral-conversations");
    assert.equal(typeof config.streamSimple, "function");
  }
});
