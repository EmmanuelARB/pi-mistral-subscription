import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type Model, normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

import mistralSubscriptionExtension from "../extensions/mistral-subscription/index.ts";
import { MISTRAL_PROVIDER_ID, MODELS } from "../src/models.ts";

const ATTRIBUTION_METADATA = { call_type: "main_call", call_source: "vibe_code", host_kind: "local" };
const OAUTH_KEY = ["placeholder", "oauth", "key"].join("-");
const API_KEY = ["placeholder", "api", "key"].join("-");
const OAUTH = { type: "oauth", access: OAUTH_KEY, refresh: "mistral-browser-sign-in", expires: 4_102_444_800_000 };

type Handler = (event: unknown, ctx: ExtensionContext) => void | Promise<void>;

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-mistral-runtime-auth-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withCapture(
  run: (capture: {
    baseUrl: string;
    payloads: Record<string, unknown>[];
    authorizations: (string | undefined)[];
  }) => Promise<void>,
): Promise<void> {
  const payloads: Record<string, unknown>[] = [];
  const authorizations: (string | undefined)[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    payloads.push(JSON.parse(body));
    authorizations.push(req.headers.authorization);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'data: {"id":"test","object":"chat.completion.chunk","created":0,"model":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await run({ baseUrl: `http://127.0.0.1:${address.port}`, payloads, authorizations });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function model(baseUrl: string): Model<"mistral-conversations"> {
  const config = MODELS.find((entry) => entry.id === "mistral-medium-3.5");
  assert.ok(config);
  return {
    ...config,
    api: "mistral-conversations",
    compat: undefined,
    provider: MISTRAL_PROVIDER_ID,
    baseUrl,
  } as unknown as Model<"mistral-conversations">;
}

function transcript() {
  return normalizeContext({
    systemPrompt: "test",
    messages: [{ role: "user", content: "Hello", timestamp: 0 }],
  });
}

function scheduler(pending: Promise<void>[]) {
  return (task: () => Promise<void>) => {
    const promise = Promise.resolve().then(task);
    pending.push(promise);
    void promise.catch(() => {});
  };
}

async function flush(pending: Promise<void>[]): Promise<void> {
  while (pending.length > 0) await Promise.all(pending.splice(0));
}

test("real ModelRegistry gates OAuth, explicit overrides and runtime API keys", async () => {
  await withTempDir(async (dir) => {
    const previousOffline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    try {
      await writeFile(join(dir, "auth.json"), JSON.stringify({ mistral: OAUTH }));
      const runtime = await ModelRuntime.create({
        authPath: join(dir, "auth.json"),
        modelsPath: join(dir, "models.json"),
        catalogBaseUrl: "http://127.0.0.1:9",
        refreshOnCreate: false,
      });
      const handlers = new Map<string, Handler>();
      const pending: Promise<void>[] = [];
      mistralSubscriptionExtension(
        {
          registerProvider: (id: string, config: Parameters<ModelRuntime["registerProvider"]>[1]) =>
            runtime.registerProvider(id, config),
          registerCommand: () => {},
          on: (event: string, handler: Handler) => handlers.set(event, handler),
        } as unknown as ExtensionAPI,
        {
          agentDir: dir,
          fetch: async () => {
            throw new Error("unexpected network request");
          },
          schedule: scheduler(pending),
        },
      );
      await runtime.refresh({ allowNetwork: false });
      const registry = new ModelRegistry(runtime);
      const ctx = {
        model: runtime.getModels().find((entry) => entry.provider === MISTRAL_PROVIDER_ID),
        modelRegistry: registry,
        hasUI: false,
        ui: { notify: () => {}, setStatus: () => {} },
      } as unknown as ExtensionContext;
      await handlers.get("session_start")?.({}, ctx);
      await flush(pending);

      await withCapture(async ({ baseUrl, payloads, authorizations }) => {
        const requestModel = model(baseUrl);
        const request = (options?: SimpleStreamOptions) =>
          registry.streamSimple(requestModel, transcript(), options).result();

        const oauthResult = await request();
        assert.equal(oauthResult.stopReason, "stop", oauthResult.errorMessage);
        assert.deepEqual(payloads[0]?.metadata, ATTRIBUTION_METADATA);

        const overrideResult = await request({ apiKey: API_KEY });
        assert.equal(overrideResult.stopReason, "stop", overrideResult.errorMessage);
        assert.equal(payloads[1]?.metadata, undefined, "a different explicit key is not attributed");

        await runtime.setRuntimeApiKey(MISTRAL_PROVIDER_ID, API_KEY);
        const apiResult = await request();
        assert.equal(apiResult.stopReason, "stop", apiResult.errorMessage);
        assert.equal(payloads[2]?.metadata, undefined, "runtime API-key auth needs no model_select event");
        assert.deepEqual(authorizations, [`Bearer ${OAUTH_KEY}`, `Bearer ${API_KEY}`, `Bearer ${API_KEY}`]);
      });
    } finally {
      if (previousOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = previousOffline;
    }
  });
});

test("an unreadable OAuth key fails closed before any HTTP request", async () => {
  await withTempDir(async (dir) => {
    const registrations = new Map<string, ProviderConfig>();
    const handlers = new Map<string, Handler>();
    const pending: Promise<void>[] = [];
    mistralSubscriptionExtension(
      {
        registerProvider: (id: string, config: ProviderConfig) => registrations.set(id, config),
        registerCommand: () => {},
        on: (event: string, handler: Handler) => handlers.set(event, handler),
      } as unknown as ExtensionAPI,
      {
        agentDir: dir,
        fetch: async () => {
          throw new Error("unexpected network request");
        },
        schedule: scheduler(pending),
      },
    );
    const ctx = {
      model: { provider: MISTRAL_PROVIDER_ID, id: "mistral-medium-3.5" },
      modelRegistry: {
        getAll: () => [],
        isUsingOAuth: () => true,
        getApiKeyForProvider: async () => undefined,
      },
      hasUI: false,
      ui: { notify: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext;
    await handlers.get("session_start")?.({}, ctx);
    await flush(pending);

    await withCapture(async ({ baseUrl, payloads }) => {
      const streamSimple = registrations.get(MISTRAL_PROVIDER_ID)?.streamSimple;
      assert.ok(streamSimple);
      const result = await streamSimple(model(baseUrl), transcript(), { apiKey: OAUTH_KEY }).result();
      assert.equal(result.stopReason, "error");
      assert.match(result.errorMessage ?? "", /credentials could not be resolved/);
      assert.deepEqual(payloads, [], "no request is sent when attribution cannot be verified");
    });
  });
});
