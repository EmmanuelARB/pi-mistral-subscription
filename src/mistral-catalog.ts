import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import { isRecord } from "./type-guards.ts";

export const MISTRAL_MODELS_URL = "https://api.mistral.ai/v1/models";
// Mistral publishes per-model rates in both currencies in its documentation
// Markdown (checked live 2026-12-17). The API itself has no pricing endpoint:
// every `/v1/models/pricing` shape answers 404, and a model record carries no
// price field. Docs are therefore the only machine-readable source.
export const MISTRAL_DOCS_PRICING_URL = "https://docs.mistral.ai/llms/inference/pricing/llms.txt";
export const MISTRAL_DOCS_MODEL_URL = (slug: string) => `https://docs.mistral.ai/llms/models/${slug}/llms.txt`;

export const CATALOG_CACHE_FILE = "mistral-catalog-cache.json";
export const CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Pi requires a max output size; Mistral documents one per model but only on the
// docs page, so an undocumented model gets a conservative cap.
export const DEFAULT_MAX_TOKENS = 32_768;
const DOCS_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 8_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Per-million-token rates in one currency. */
export type PriceSet = { input: number; cacheRead: number; output: number };

/** A model Pi does not ship, ready to append to the `mistral` catalog. */
export type DiscoveredModel = Extract<ProviderModelConfig, { type?: "chat" }> & {
  api: Api;
  provider: string;
  baseUrl: string;
};

export type CatalogCache = {
  version: 1;
  fetchedAt: number;
  models: DiscoveredModel[];
  /** Euro rates by model id, for the status command; Pi's cost field is USD. */
  euroPrices: Record<string, PriceSet>;
};

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Pi's thinking levels mapped to the `reasoning_effort` values the model
 * accepts, taken straight from the API's `reasoning_efforts` list. A level the
 * model does not accept stays null, so Pi never offers it.
 */
export function thinkingLevelMap(
  efforts: readonly string[],
  reasoning: boolean,
): NonNullable<Model<Api>["thinkingLevelMap"]> | undefined {
  if (!reasoning) return undefined;
  const map: Record<string, string | null> = { off: efforts.includes("none") ? "none" : null };
  for (const level of THINKING_LEVELS) map[level] = efforts.includes(level) ? level : null;
  return map as NonNullable<Model<Api>["thinkingLevelMap"]>;
}

/** A `/v1/models` entry, reduced to what the mapping reads. */
export type CatalogEntry = {
  id: string;
  name: string;
  description: string;
  chat: boolean;
  vision: boolean;
  reasoning: boolean;
  aliases: string[];
  contextWindow: number | null;
  efforts: string[];
  deprecated: boolean;
};

export function parseCatalogEntry(value: unknown): CatalogEntry | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (typeof id !== "string" || id.length === 0) return null;
  const capabilities = isRecord(value.capabilities) ? value.capabilities : {};
  const name = typeof value.name === "string" && value.name.length > 0 ? value.name : id;
  const contextWindow = value.max_context_length;
  return {
    id,
    name,
    description: typeof value.description === "string" ? value.description : "",
    chat: capabilities.completion_chat === true,
    vision: capabilities.vision === true,
    reasoning: capabilities.reasoning === true,
    aliases: stringArray(value.aliases),
    contextWindow: positiveInteger(contextWindow) ? contextWindow : null,
    efforts: stringArray(value.reasoning_efforts),
    deprecated:
      value.deprecation === true || (typeof value.deprecation === "string" && value.deprecation.trim().length > 0),
  };
}

/** What a docs model page adds: the IDs it covers, its output cap and its rates. */
export type DocsModelPage = {
  ids: string[];
  maxTokens: number | null;
  usd: PriceSet | null;
  eur: PriceSet | null;
};

function parseTokenCount(text: string): number | null {
  const match = /(\d+(?:\.\d+)?)\s*([KM])?/u.exec(text.trim());
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  // Mistral writes 1M for 1 048 576 tokens, so the suffixes are binary.
  const scale = match[2] === "M" ? 1024 * 1024 : match[2] === "K" ? 1024 : 1;
  return Math.round(value * scale);
}

function parseUsdCell(cell: string): number | null {
  const match = /\$\s*(\d+(?:\.\d+)?)/u.exec(cell);
  return match ? Number(match[1]) : null;
}

function parseEurCell(cell: string): number | null {
  const match = /(\d+(?:\.\d+)?)\s*€/u.exec(cell);
  return match ? Number(match[1]) : null;
}

function priceSet(rows: Map<string, string[]>): { usd: PriceSet | null; eur: PriceSet | null } {
  const read = (label: string, key: "usd" | "eur"): number | null => {
    const cells = rows.get(label);
    if (!cells) return null;
    return key === "usd" ? parseUsdCell(cells[1] ?? "") : parseEurCell(cells[2] ?? "");
  };
  const usd = { input: read("input", "usd"), cacheRead: read("cached input", "usd"), output: read("output", "usd") };
  const eur = { input: read("input", "eur"), cacheRead: read("cached input", "eur"), output: read("output", "eur") };
  const complete = (set: Record<string, number | null>): PriceSet | null => {
    const { input, cacheRead, output } = set;
    if (!nonNegativeNumber(input) || !nonNegativeNumber(cacheRead) || !nonNegativeNumber(output)) return null;
    return { input, cacheRead, output };
  };
  return { usd: complete(usd), eur: complete(eur) };
}

function pricingRows(markdown: string): Map<string, string[]> | null {
  const rows = new Map<string, string[]>();
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    // Leading and trailing empty cells come from the surrounding pipes.
    const body = cells.slice(1, -1);
    if (body.length < 2) continue;
    const label = body[0].toLowerCase();
    if (label === "type" || label === "---") continue;
    if (rows.has(label)) return null;
    rows.set(label, body);
  }
  return rows;
}

/** A docs model page: `API model IDs`, `Max output tokens` and the rate table. */
export function parseDocsModelPage(markdown: string): DocsModelPage {
  const idsMatch = /API model IDs:\*\*(.*)/u.exec(markdown);
  const ids = idsMatch ? [...idsMatch[1].matchAll(/`([^`]+)`/gu)].map((match) => match[1]) : [];
  const maxTokensMatch = /Max output tokens:\*\*(.*)/u.exec(markdown);
  const rows = pricingRows(markdown);
  if (!rows) return { ids: [], maxTokens: null, usd: null, eur: null };
  const prices = priceSet(rows);
  return {
    ids,
    maxTokens: maxTokensMatch ? parseTokenCount(maxTokensMatch[1]) : null,
    usd: prices.usd,
    eur: prices.eur,
  };
}

/** The docs index: model label to page slug, for models whose slug is not their ID. */
export type PricingEntry = { slug: string; label: string; usd: PriceSet | null; eur: PriceSet | null };
export type PricingIndex = Map<string, PricingEntry>;

export function parsePricingIndex(markdown: string): PricingIndex {
  const index: PricingIndex = new Map();
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .map((cell) => cell.trim())
      .slice(1, -1);
    if (cells.length < 4) continue;
    const link = /\[([^\]]+)\]\((?:\.\.\/)*(?:\/llms)?\/models\/([^/)]+)\/llms\.txt\)/u.exec(cells[0]);
    if (!link) continue;
    const label = link[1];
    // The index packs both currencies into one cell; the model page has the
    // separate columns, so the index only provides the slug and a fallback.
    const input = parseUsdCell(cells[1] ?? "");
    const cacheRead = parseUsdCell(cells[2] ?? "");
    const output = parseUsdCell(cells[3] ?? "");
    const inputEur = parseEurCell(cells[1] ?? "");
    const cacheReadEur = parseEurCell(cells[2] ?? "");
    const outputEur = parseEurCell(cells[3] ?? "");
    index.set(link[2], {
      slug: link[2],
      label,
      usd: input !== null && cacheRead !== null && output !== null ? { input, cacheRead, output } : null,
      eur:
        inputEur !== null && cacheReadEur !== null && outputEur !== null
          ? { input: inputEur, cacheRead: cacheReadEur, output: outputEur }
          : null,
    });
  }
  return index;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

/** Candidate docs slugs for an API entry: its own ID first, then the label match. */
function slugCandidates(entry: CatalogEntry, index: PricingIndex): string[] {
  const candidates = [entry.id];
  const wanted = [normalize(entry.name), normalize(entry.description)].filter((text) => text.length > 0);
  for (const [slug, { label }] of index) {
    const normalizedLabel = normalize(label);
    if (wanted.some((text) => text === normalizedLabel || text.startsWith(`${normalizedLabel} `)))
      candidates.push(slug);
  }
  return [...new Set(candidates)];
}

type TextReadResult = { text: string | null; status: number | null };

async function readText(fetchLike: FetchLike, url: string, apiKey?: string): Promise<TextReadResult> {
  try {
    const response = await fetchLike(url, {
      headers: {
        accept: "text/plain, application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return { text: null, status: response.status };
    return { text: await response.text(), status: response.status };
  } catch {
    return { text: null, status: null };
  }
}

/** A missing document is usable as a default; a transient read failure is not. */
function isTransientFailure(result: TextReadResult): boolean {
  return result.text === null && result.status !== 404;
}

type DocsPageResult = { page: DocsModelPage | null; failed: boolean; pricing: PricingEntry | null };

async function readDocsPage(fetchLike: FetchLike, entry: CatalogEntry, index: PricingIndex): Promise<DocsPageResult> {
  let failed = false;
  let pricing: PricingEntry | null = null;
  for (const slug of slugCandidates(entry, index)) {
    const indexed = index.get(slug);
    if (indexed && !pricing) pricing = indexed;
    const result = await readText(fetchLike, MISTRAL_DOCS_MODEL_URL(slug));
    if (result.text === null) {
      if (isTransientFailure(result)) failed = true;
      continue;
    }
    const page = parseDocsModelPage(result.text);
    // Only trust a page that lists this exact API model ID. An exact-ID
    // mismatch is invalid; a label match simply is not this model, and its
    // prices must not leak into the discovered entry.
    if (page.ids.some((id) => id === entry.id)) return { page, failed: false, pricing: indexed ?? pricing };
    if (slug === entry.id) failed = true;
    else if (pricing?.slug === slug) pricing = null;
  }
  return { page: null, failed, pricing };
}

function modelFromEntry(
  entry: CatalogEntry,
  page: DocsModelPage | null,
  pricing: PricingEntry | null,
): DiscoveredModel | null {
  const rates = page?.usd ?? pricing?.usd ?? null;
  const contextWindow = entry.contextWindow;
  // Pi requires both limits. Never invent a context window when the API omits
  // it, and never let a documentation output cap exceed the API context.
  if (contextWindow === null) return null;
  const maxTokens = Math.min(page?.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow);
  return {
    id: entry.id,
    name: entry.name,
    api: "mistral-conversations",
    provider: "mistral",
    baseUrl: "https://api.mistral.ai",
    reasoning: entry.reasoning,
    ...(entry.reasoning ? { thinkingLevelMap: thinkingLevelMap(entry.efforts, entry.reasoning) } : {}),
    input: entry.vision ? ["text", "image"] : ["text"],
    // The plan covers the tokens; these rates are the pay-as-you-go reference
    // Pi's cost display uses. Zero means “not published”, not “free”.
    cost: {
      input: rates?.input ?? 0,
      output: rates?.output ?? 0,
      cacheRead: rates?.cacheRead ?? 0,
      cacheWrite: 0,
    },
    contextWindow,
    maxTokens,
  };
}

/**
 * The models Mistral serves that Pi does not list, with the rates and output
 * caps its documentation publishes. Returns null when the catalog or a
 * transient documentation read fails, so callers keep whatever they already had.
 *
 * Mistral serves one model under several names and its `aliases` list them all,
 * so the entries are grouped and each group contributes at most one model: Pi
 * already covering one name in a group means the whole model is covered.
 */
export async function fetchMistralCatalog(
  fetchLike: FetchLike,
  apiKey: string,
  options: { knownIds: ReadonlySet<string>; excludedIds?: ReadonlySet<string>; now: number },
): Promise<CatalogCache | null> {
  const catalogResult = await readText(fetchLike, MISTRAL_MODELS_URL, apiKey);
  if (catalogResult.text === null) return null;
  const payload = parseJson(catalogResult.text);
  if (!isRecord(payload) || !Array.isArray(payload.data)) return null;

  if (payload.data.length === 0) return null;
  const entries = payload.data.map(parseCatalogEntry).filter((entry): entry is CatalogEntry => entry !== null);
  const chatEntries = entries.filter((entry) => entry.chat);
  if (chatEntries.length === 0) return null;
  const excluded = options.excludedIds ?? new Set<string>();
  const wanted = aliasGroups(chatEntries.filter((entry) => !entry.deprecated))
    .filter((group) => group.members.length > 0)
    .filter((group) => ![...group.names].some((name) => options.knownIds.has(name) || excluded.has(name)))
    .map((group) => group.members);
  if (wanted.length === 0) return { version: 1, fetchedAt: options.now, models: [], euroPrices: {} };

  const indexResult = await readText(fetchLike, MISTRAL_DOCS_PRICING_URL);
  if (isTransientFailure(indexResult)) return null;
  const index = indexResult.text === null ? new Map<string, PricingEntry>() : parsePricingIndex(indexResult.text);

  const chosen = new Map<
    string,
    { entry: CatalogEntry; page: DocsModelPage | null; failed: boolean; pricing: PricingEntry | null }
  >();
  const queue = wanted;
  const workers = Array.from({ length: Math.min(DOCS_CONCURRENCY, queue.length) }, async () => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      const picked = await pickRepresentative(fetchLike, group, index);
      chosen.set(picked.entry.id, picked);
    }
  });
  await Promise.all(workers);
  // Do not replace a good cache with a partially refreshed one when any docs
  // read failed transiently. Confirmed 404 pages still use the documented
  // defaults and do not set `failed`.
  if ([...chosen.values()].some(({ failed }) => failed)) return null;

  const models = [...chosen.values()]
    .map(({ entry, page, pricing }) => modelFromEntry(entry, page, pricing))
    .filter((model): model is DiscoveredModel => model !== null);
  if (chosen.size > 0 && models.length === 0) return null;
  const euroPrices: Record<string, PriceSet> = {};
  const modelIds = new Set(models.map((model) => model.id));
  for (const [id, { entry, page, pricing }] of chosen) {
    if (!modelIds.has(id)) continue;
    const eur = page?.eur ?? pricing?.eur ?? index.get(id)?.eur ?? index.get(entry.id)?.eur ?? null;
    if (eur) euroPrices[id] = eur;
  }
  return { version: 1, fetchedAt: options.now, models, euroPrices };
}

type AliasGroup = { members: CatalogEntry[]; names: Set<string> };

/**
 * Groups entries that name each other in `aliases`; the API lists them both
 * ways. Names carry every alias, so a group counts as covered when Pi lists
 * one of them, even if Mistral does not serve that name as its own record.
 */
function aliasGroups(entries: CatalogEntry[]): AliasGroup[] {
  const parent = new Map<string, string>();
  const ensure = (id: string): string => {
    if (!parent.has(id)) parent.set(id, id);
    return id;
  };
  const find = (id: string): string => {
    let root = ensure(id);
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    return root;
  };
  for (const entry of entries) {
    for (const alias of entry.aliases) {
      const left = find(entry.id);
      const right = find(alias);
      if (left !== right) parent.set(left, right);
    }
    ensure(entry.id);
  }
  const groups = new Map<string, AliasGroup>();
  for (const entry of entries) {
    const root = find(entry.id);
    const group = groups.get(root) ?? { members: [], names: new Set<string>() };
    group.members.push(entry);
    group.names.add(entry.id);
    for (const alias of entry.aliases) group.names.add(alias);
    groups.set(root, group);
  }
  return [...groups.values()];
}

/**
 * One model per group. The docs page settles which name is canonical: Mistral
 * lists the primary API model ID first, so `mistral-5-nano` wins over its
 * pinned `mistral-5-0-nano` twin. Without a page, the shortest name wins, then
 * alphabetical order, so the result never depends on response order.
 */
async function pickRepresentative(
  fetchLike: FetchLike,
  group: CatalogEntry[],
  index: PricingIndex,
): Promise<{ entry: CatalogEntry; page: DocsModelPage | null; failed: boolean; pricing: PricingEntry | null }> {
  const ordered = [...group].sort((left, right) => left.id.length - right.id.length || left.id.localeCompare(right.id));
  let failed = false;
  let pricing: PricingEntry | null = null;
  for (const entry of ordered) {
    const result = await readDocsPage(fetchLike, entry, index);
    if (result.failed) failed = true;
    if (result.pricing && !pricing) pricing = result.pricing;
    if (!result.page) continue;
    const canonicalId = result.page.ids.find((id) => group.some((member) => member.id === id));
    const canonical = group.find((member) => member.id === canonicalId) ?? entry;
    return { entry: canonical, page: result.page, failed: false, pricing: result.pricing ?? pricing };
  }
  return { entry: ordered[0], page: null, failed, pricing };
}

/** Euro rates of one model, or null when Mistral publishes none. */
export function euroPriceFor(prices: Record<string, PriceSet>, modelId: string): PriceSet | null {
  const price = prices[modelId];
  if (!price) return null;
  const usable = Number.isFinite(price.input) && Number.isFinite(price.output) && price.input > 0 && price.output > 0;
  return usable ? price : null;
}

function cachePath(agentDir: string): string {
  return join(agentDir, CATALOG_CACHE_FILE);
}

/** The cache directory Pi itself uses. */
export function defaultAgentDir(): string {
  return getAgentDir();
}

const DISCOVERED_MODEL_KEYS = new Set([
  "id",
  "name",
  "type",
  "api",
  "provider",
  "baseUrl",
  "reasoning",
  "thinkingLevelMap",
  "input",
  "cost",
  "contextWindow",
  "maxTokens",
]);
const THINKING_MAP_KEYS = new Set(["off", ...THINKING_LEVELS]);

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function nonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isThinkingLevelMap(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([level, effort]) => THINKING_MAP_KEYS.has(level) && (typeof effort === "string" || effort === null),
    )
  );
}

function isDiscoveredModel(value: unknown): value is DiscoveredModel {
  if (!isRecord(value) || !Object.keys(value).every((key) => DISCOVERED_MODEL_KEYS.has(key))) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0) return false;
  if (typeof value.name !== "string" || value.name.trim().length === 0) return false;
  if (value.type !== undefined && value.type !== "chat") return false;
  if (value.api !== "mistral-conversations" || value.provider !== "mistral") return false;
  if (value.baseUrl !== "https://api.mistral.ai") return false;
  if (typeof value.reasoning !== "boolean") return false;
  if (value.thinkingLevelMap !== undefined && !isThinkingLevelMap(value.thinkingLevelMap)) return false;
  const input = value.input;
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    !input.includes("text") ||
    !input.every((entry) => entry === "text" || entry === "image")
  ) {
    return false;
  }
  const cost = value.cost;
  if (!isRecord(cost) || !["input", "output", "cacheRead", "cacheWrite"].every((key) => nonNegativeNumber(cost[key]))) {
    return false;
  }
  const contextWindow = value.contextWindow;
  const maxTokens = value.maxTokens;
  return positiveInteger(contextWindow) && positiveInteger(maxTokens) && maxTokens <= contextWindow;
}

function parsePrice(value: unknown): PriceSet | null {
  if (!isRecord(value)) return null;
  const input = value.input;
  const cacheRead = value.cacheRead;
  const output = value.output;
  if (!nonNegativeNumber(input) || !nonNegativeNumber(cacheRead) || !nonNegativeNumber(output)) return null;
  return { input, cacheRead, output };
}

function parseCache(value: unknown): CatalogCache | null {
  if (!isRecord(value) || value.version !== 1) return null;
  const fetchedAt = finiteNumber(value.fetchedAt);
  if (fetchedAt === null || fetchedAt < 0 || !Array.isArray(value.models)) return null;
  const models: DiscoveredModel[] = [];
  for (const model of value.models) {
    if (!isDiscoveredModel(model)) return null;
    models.push(model);
  }
  const euroPrices: Record<string, PriceSet> = {};
  if (value.euroPrices !== undefined) {
    if (!isRecord(value.euroPrices)) return null;
    for (const [id, valuePrice] of Object.entries(value.euroPrices)) {
      const price = parsePrice(valuePrice);
      if (id.length === 0 || !price) return null;
      euroPrices[id] = price;
    }
  }
  return { version: 1, fetchedAt, models, euroPrices };
}

/** The discovery cache, or null when absent or unreadable. */
export function readCatalogCache(agentDir: string): CatalogCache | null {
  try {
    return parseCache(JSON.parse(readFileSync(cachePath(agentDir), "utf8")));
  } catch {
    return null;
  }
}

/** Write the cache atomically; a failure is not worth interrupting a session. */
export function writeCatalogCache(agentDir: string, cache: CatalogCache): void {
  const validated = parseCache(cache);
  if (!validated) return;
  const path = cachePath(agentDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(validated, null, 2));
    renameSync(temporary, path);
  } catch {
    // The in-memory catalog still works for this session.
  }
}

/** Whether a stored fetch timestamp is still inside the freshness window. */
export function isFetchFresh(fetchedAt: number, now: number): boolean {
  return fetchedAt > 0 && fetchedAt <= now && now - fetchedAt < CATALOG_CACHE_TTL_MS;
}
