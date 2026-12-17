import type { Api, Model } from "@earendil-works/pi-ai";

import type { DiscoveredModel } from "./mistral-catalog.ts";

// Mistral rejected these IDs with a subscription key on 2026-10-31.
// Older Pi catalogs can still list them.
const UNAVAILABLE_MODELS = new Set([
  "devstral-medium-2507",
  "devstral-small-2505",
  "devstral-small-2507",
  "labs-leanstral-1-5-1",
  "mistral-large-2411",
  "mistral-large-4-0-8",
  "mistral-nemo",
  "pixtral-large-latest",
]);

/** Whether the sign-in hid this ID; the catalog discovery must not bring it back. */
export function isUnavailableModel(id: string): boolean {
  return UNAVAILABLE_MODELS.has(id);
}

/** The hidden IDs, for a caller that must skip them before choosing a model. */
export const unavailableModelIds: ReadonlySet<string> = UNAVAILABLE_MODELS;

export function subscriptionModels(models: Model<Api>[]): Model<Api>[] {
  return models.filter((model) => !isUnavailableModel(model.id));
}

/**
 * Pi's catalog plus the models Mistral serves beyond it. A model Pi already
 * lists keeps Pi's metadata; a hidden ID is never re-added.
 */
export function withDiscoveredModels(models: Model<Api>[], discovered: readonly DiscoveredModel[]): Model<Api>[] {
  const visible = subscriptionModels(models);
  if (discovered.length === 0) return visible;
  const known = new Set(visible.map((model) => model.id));
  const additions = discovered
    .filter((model) => !known.has(model.id) && !isUnavailableModel(model.id))
    .map((model) => ({ ...model, provider: "mistral" }) as unknown as Model<Api>);
  return additions.length === 0 ? visible : [...visible, ...additions];
}
