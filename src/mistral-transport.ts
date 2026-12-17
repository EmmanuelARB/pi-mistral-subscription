import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

import { isRecord } from "./type-guards.ts";

// Mistral meters a completion against a plan's included Vibe Code budget only
// when the request body carries client telemetry metadata; a request without it
// is billed as pay-as-you-go API usage, which the API answers with 402 once
// that budget is exhausted. A live check (2026-11-19, owner-approved) showed a
// non-empty `metadata.call_type` is the switch and that Mistral does not
// validate its value. Mistral Vibe sends `call_type: "main_call"` with the
// constants `call_source: "vibe_code"` and `host_kind: "local"` on every
// completion, so this package mirrors those exact fields.
const ATTRIBUTION_METADATA = {
  call_type: "main_call",
  call_source: "vibe_code",
  host_kind: "local",
} as const;

// Pi's extension loader virtualizes only pi-ai's root, compat, models, oauth
// and providers/all entrypoints, so an installed extension cannot resolve
// `@earendil-works/pi-ai/api/mistral-conversations` directly. The built-in
// mistral provider exposes the same native implementation through
// providers/all, which resolves both installed and from a checkout.
type NativeStreamSimple = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;
type NativeStream = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: StreamOptions,
) => AssistantMessageEventStream;

function getNativeStreamSimple(): NativeStreamSimple {
  const nativeMistral = builtinProviders().find((provider) => provider.id === "mistral");
  if (!nativeMistral) {
    throw new Error("Pi has no built-in mistral provider to stream through.");
  }
  // The native dispatcher is a lexical arrow, so the bind is typing only.
  return nativeMistral.streamSimple.bind(nativeMistral);
}

function getNativeStream(): NativeStream {
  const nativeMistral = builtinProviders().find((provider) => provider.id === "mistral");
  if (!nativeMistral) {
    throw new Error("Pi has no built-in mistral provider to stream through.");
  }
  return nativeMistral.stream.bind(nativeMistral);
}

/** Whether a request should carry the plan-attribution metadata. */
export type AttributionGate = (model: Model<Api>, options: StreamOptions | undefined) => boolean | Promise<boolean>;

function withAttributionMetadata<TOptions extends StreamOptions>(
  options: TOptions | undefined,
  gate: AttributionGate,
): TOptions {
  const onPayload = options?.onPayload;
  return {
    ...options,
    onPayload: async (payload: unknown, model: Model<Api>) => {
      // Pi's own request-inspection hook runs first, so its replacement is
      // what the attribution metadata is added to. Evaluating the gate here,
      // rather than when the stream is created, also means request auth has
      // already been resolved by Pi.
      const next = await onPayload?.(payload, model);
      const base = next ?? payload;
      if (!isRecord(base) || !(await gate(model, options))) return base;
      return { ...base, metadata: { ...(isRecord(base.metadata) ? base.metadata : {}), ...ATTRIBUTION_METADATA } };
    },
  } as TOptions;
}

function isRawMistralRequest(options: SimpleStreamOptions | undefined): boolean {
  return options !== undefined && ("reasoningEffort" in options || "promptMode" in options);
}

/**
 * Pi's native mistral-conversations streaming, with Mistral's plan-attribution
 * metadata added when `gate` admits the request. Request conversion, SSE parsing,
 * tool handling, usage accounting and cancellation all stay in Pi's
 * implementation; this never reimplements or proxies them. While the gate
 * rejects the request, its payload goes out exactly as Pi ships it.
 */
export function mistralTransport(
  gate: AttributionGate,
  loadNative: () => NativeStreamSimple = getNativeStreamSimple,
  loadRawNative: () => NativeStream = getNativeStream,
) {
  let nativeStream: NativeStreamSimple | undefined;
  let nativeRawStream: NativeStream | undefined;
  return (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    // Resolve on first use so a missing native provider does not prevent the
    // extension's OAuth and model-overlay registrations from loading.
    if (isRawMistralRequest(options)) {
      nativeRawStream ??= loadRawNative();
      return nativeRawStream(model, context, withAttributionMetadata(options, gate));
    }
    nativeStream ??= loadNative();
    return nativeStream(model, context, withAttributionMetadata(options, gate));
  };
}
