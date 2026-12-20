import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

/**
 * nanoGPT custom provider for pi.
 *
 * - Endpoint: OpenAI-compatible at https://api.nano-gpt.com/api/v1 — the
 *   canonical API host from the nanoGPT docs (nano-gpt.com serves the web app;
 *   key-based integrations use the `api.` subdomain).
 * - Auth: pi resolves the credential itself — an api key stored in
 *   `~/.pi/agent/auth.json` under provider id "nano-gpt" (via `/login nano-gpt`)
 *   takes priority; `NANOGPT_API_KEY` env var is the fallback (`$NANOGPT_API_KEY`
 *   interpolation below is pi's own resolution, no manual shim needed).
 * - Models: discovered lazily via `refreshModels` — never blocks startup, honors
 *   the shared abort signal, and skips network entirely on offline init.
 *
 * Catalog discovery uses `GET /api/v1/models?detailed=true`. The detailed shape
 * carries real per-model metadata (context window, output cap, vision/reasoning
 * capabilities, at-cost USD pricing), so this extension keeps no hardcoded
 * per-model tables. Successful snapshots are persisted through pi's models
 * store and restored offline; a failed refresh keeps the last-known list.
 */

/** Canonical API host for key-based integrations (nanoGPT docs: API Hosts). */
const BASE_URL = "https://api.nano-gpt.com/api/v1";

/**
 * Catalog snapshot lifetime. The models endpoint serves
 * `cache-control: s-maxage=300`, so a five-minute-old snapshot is reused unless
 * the refresh is forced (`context.force`).
 */
const CATALOG_TTL_MS = 5 * 60 * 1000;

/** Fallback when the detailed record omits `context_length` (4 of ~600 models). */
const DEFAULT_CONTEXT_WINDOW = 128_000;

/** Fallback when the detailed record omits `max_output_tokens`. */
const DEFAULT_MAX_TOKENS = 8192;

/**
 * A chat entry. Pi 1.0.0 types `ProviderModelConfig` as a chat/image/classifier
 * union; this provider's catalog is chat-only, so every entry carries the
 * explicit discriminator (Pi still defaults an omitted `type` to `"chat"`).
 */
export type NanoGptModelConfig = ProviderModelConfig & { type: "chat" };

/** Supported `sort` values from the models endpoint documentation, plus `none`. */
type ModelSort = "favorites" | "mostused" | "none";

/**
 * `NANOGPT_MODEL_SORT` selects the catalog ordering:
 *
 * - `favorites` (default) — the account's recently used models first. Requires a
 *   valid API key; the API falls back to normal ordering otherwise.
 * - `mostused` — globally most-used models first (no auth required).
 * - `none` / `off` — leave the API's default catalog order.
 */
export function requestedSort(env: string | undefined = process.env.NANOGPT_MODEL_SORT): ModelSort {
	const value = env?.trim().toLowerCase();
	if (value === "none" || value === "off" || value === "") return "none";
	if (value === "mostused") return "mostused";
	return "favorites";
}

/** Build the detailed models URL, including the requested ordering. */
export function buildModelsUrl(sort: ModelSort = requestedSort()): string {
	const url = new URL(`${BASE_URL}/models`);
	url.searchParams.set("detailed", "true");
	if (sort !== "none") url.searchParams.set("sort", sort);
	return url.toString();
}

/** One raw record from `GET /api/v1/models?detailed=true` (fields validated at read time). */
export interface NanoGptRawModel {
	id?: unknown;
	name?: unknown;
	context_length?: unknown;
	max_output_tokens?: unknown;
	capabilities?: { reasoning?: unknown; vision?: unknown } | null;
	architecture?: { input_modalities?: unknown } | null;
	pricing?: {
		prompt?: unknown;
		completion?: unknown;
		cacheReadInputPer1kTokens?: unknown;
		cacheWriteInputPer1kTokens?: unknown;
		unit?: unknown;
	} | null;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
	const n = finiteNumber(value);
	return n !== undefined && n > 0 ? n : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
	const n = finiteNumber(value);
	return n !== undefined && n >= 0 ? n : undefined;
}

/** Convert a price to per-million-token units (documented default unit). */
function perMillionTokens(value: unknown, unit: unknown): number | undefined {
	const n = finiteNumber(value);
	if (n === undefined) return undefined;
	const normalized = typeof unit === "string" ? unit.toLowerCase() : "";
	return normalized.includes("per_1k") ? n * 1000 : n;
}

/** Convert a per-1k-token rate to per-million-token units. */
function perThousandTokens(value: unknown): number | undefined {
	const n = finiteNumber(value);
	return n === undefined ? undefined : n * 1000;
}

export function clampMaxTokens(maxTokens: number, contextWindow: number): number {
	return Number.isFinite(contextWindow) && maxTokens > contextWindow ? contextWindow : maxTokens;
}

/**
 * Prefer the catalog's declared input modalities; fall back to the `vision`
 * capability flag when `architecture` is absent (docs: catalog fields are
 * additive).
 */
function inputModalities(raw: NanoGptRawModel): ("text" | "image")[] {
	const declared = raw.architecture?.input_modalities;
	if (Array.isArray(declared)) {
		const input = declared.filter((modality): modality is "text" | "image" => modality === "text" || modality === "image");
		if (input.length > 0) return input;
	}
	return raw.capabilities?.vision === true ? ["text", "image"] : ["text"];
}

/**
 * Map one detailed catalog record to pi's model metadata.
 *
 * `capabilities.reasoning` is the authoritative flag; the `:thinking` id suffix
 * is also treated as reasoning because a few variant ids ship without the flag.
 */
export function mapNanoGptModel(raw: NanoGptRawModel): NanoGptModelConfig | undefined {
	if (typeof raw.id !== "string" || raw.id.length === 0) return undefined;

	const pricing = raw.pricing ?? {};
	const input = nonNegativeNumber(perMillionTokens(pricing.prompt, pricing.unit)) ?? 0;
	const output = nonNegativeNumber(perMillionTokens(pricing.completion, pricing.unit)) ?? 0;
	const contextWindow = positiveNumber(raw.context_length) ?? DEFAULT_CONTEXT_WINDOW;

	return {
		type: "chat",
		id: raw.id,
		name: typeof raw.name === "string" && raw.name.length > 0 ? raw.name : raw.id,
		reasoning: raw.capabilities?.reasoning === true || raw.id.toLowerCase().endsWith(":thinking"),
		input: inputModalities(raw),
		// Unknown cache rates fall back to the input rate: over-reporting spend is
		// less harmful than silently under-reporting it.
		cost: {
			input,
			output,
			cacheRead: nonNegativeNumber(perThousandTokens(pricing.cacheReadInputPer1kTokens)) ?? input,
			cacheWrite: nonNegativeNumber(perThousandTokens(pricing.cacheWriteInputPer1kTokens)) ?? input,
		},
		contextWindow,
		maxTokens: clampMaxTokens(positiveNumber(raw.max_output_tokens) ?? DEFAULT_MAX_TOKENS, contextWindow),
	};
}

/** Structural subset of pi's `Model` that a persisted snapshot round-trips. */
export interface StoredModelLike {
	id?: unknown;
	name?: unknown;
	reasoning?: unknown;
	input?: unknown;
	cost?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown } | null;
	contextWindow?: unknown;
	maxTokens?: unknown;
}

function storedInput(value: unknown): ("text" | "image")[] {
	if (Array.isArray(value)) {
		const input = value.filter((modality): modality is "text" | "image" => modality === "text" || modality === "image");
		if (input.length > 0) return input;
	}
	return ["text"];
}

/**
 * Restore provider configs from a persisted snapshot. Only the fields pi needs
 * from an extension model are kept, so stored `api`/`baseUrl` values can never
 * override a future host change.
 */
export function modelsFromStored(models: readonly StoredModelLike[] | undefined): NanoGptModelConfig[] {
	if (!models) return [];
	const restored: NanoGptModelConfig[] = [];
	for (const model of models) {
		if (typeof model.id !== "string" || model.id.length === 0) continue;
		const rates = model.cost ?? {};
		const input = nonNegativeNumber(rates.input) ?? 0;
		const contextWindow = positiveNumber(model.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
		restored.push({
			type: "chat",
			id: model.id,
			name: typeof model.name === "string" && model.name.length > 0 ? model.name : model.id,
			reasoning: model.reasoning === true,
			input: storedInput(model.input),
			cost: {
				input,
				output: nonNegativeNumber(rates.output) ?? 0,
				cacheRead: nonNegativeNumber(rates.cacheRead) ?? input,
				cacheWrite: nonNegativeNumber(rates.cacheWrite) ?? input,
			},
			contextWindow,
			maxTokens: clampMaxTokens(positiveNumber(model.maxTokens) ?? DEFAULT_MAX_TOKENS, contextWindow),
		});
	}
	return restored;
}

/** A persisted model carries the full pi `Model` shape expected by the store. */
type PersistedModel = NanoGptModelConfig & {
	provider: string;
	api: "openai-completions";
	baseUrl: string;
};

/**
 * Models store entries are typed as pi `Model`s, so the persisted snapshot gets
 * the provider/api/baseUrl fields. They are stripped again on restore.
 */
function withProviderMetadata(models: NanoGptModelConfig[]): PersistedModel[] {
	return models.map((model) => ({
		...model,
		provider: "nano-gpt",
		api: "openai-completions",
		baseUrl: BASE_URL,
	}));
}

// ---------------------------------------------------------------------------
// Routing config (per-model provider pins; sort/caching infrastructure)
// ---------------------------------------------------------------------------

/** Supported `provider.sort` values, normalized on load. */
export const PROVIDER_SORT_VALUES = [
	"speed",
	"throughput",
	"latency",
	"price",
	"auto",
	"none",
	"default",
] as const;
export type ProviderSort = (typeof PROVIDER_SORT_VALUES)[number];

/** Supported prompt-cache routing modes. */
export const CACHING_MODE_VALUES = ["off", "on", "sticky"] as const;
export type CachingMode = (typeof CACHING_MODE_VALUES)[number];

export interface ModelOverride {
	provider?: string;
	sort?: ProviderSort;
	caching?: CachingMode;
}

/** Persisted overrides schema stored under Pi's agent directory. */
export interface RoutingConfig {
	sort?: ProviderSort;
	caching?: CachingMode;
	models?: Record<string, ModelOverride>;
}

export type RoutingSource = "model" | "config" | "env";

export interface ResolvedSetting<T> {
	value: T;
	source: RoutingSource;
}

export interface EffectiveRouting {
	modelId?: string;
	pin?: ResolvedSetting<string>;
	sort?: ResolvedSetting<ProviderSort>;
	caching?: ResolvedSetting<CachingMode>;
}

export interface RequestRoutingOverrides {
	provider?: { only: string[] } | { sort: ProviderSort };
	caching?: true;
	stickyProvider?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize a `provider.sort` value; unknown values are ignored. */
export function normalizeProviderSort(value: unknown): ProviderSort | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return (PROVIDER_SORT_VALUES as readonly string[]).includes(normalized)
		? (normalized as ProviderSort)
		: undefined;
}

/** Normalize a caching mode; boolean / "true" / "false" aliases map to on/off. */
export function normalizeCachingMode(value: unknown): CachingMode | undefined {
	if (typeof value === "boolean") return value ? "on" : "off";
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "true") return "on";
	if (normalized === "false") return "off";
	return (CACHING_MODE_VALUES as readonly string[]).includes(normalized)
		? (normalized as CachingMode)
		: undefined;
}

/** Validate and sanitize arbitrary parsed JSON into the config schema. */
export function sanitizeConfig(value: unknown): RoutingConfig {
	if (!isRecord(value)) return {};
	const out: RoutingConfig = {};
	const sort = normalizeProviderSort(value.sort);
	if (sort !== undefined) out.sort = sort;
	const caching = normalizeCachingMode(value.caching);
	if (caching !== undefined) out.caching = caching;
	if (isRecord(value.models)) {
		const models: Record<string, ModelOverride> = {};
		for (const [modelId, raw] of Object.entries(value.models)) {
			if (modelId.trim() === "" || !isRecord(raw)) continue;
			const entry: ModelOverride = {};
			if (typeof raw.provider === "string" && raw.provider.trim() !== "") {
				entry.provider = raw.provider.trim();
			}
			const entrySort = normalizeProviderSort(raw.sort);
			if (entrySort !== undefined) entry.sort = entrySort;
			const entryCaching = normalizeCachingMode(raw.caching);
			if (entryCaching !== undefined) entry.caching = entryCaching;
			if (Object.keys(entry).length > 0) models[modelId] = entry;
		}
		if (Object.keys(models).length > 0) out.models = models;
	}
	return out;
}

/** Config path; override with NANOGPT_PROVIDER_CONFIG (used by tests). */
export function configFilePath(env: Record<string, string | undefined> = process.env): string {
	const override = env.NANOGPT_PROVIDER_CONFIG?.trim();
	if (override) return override;
	const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(agentDir, "nano-gpt-provider", "config.json");
}

/** Load and sanitize the persisted config; missing/corrupt/unreadable -> {}. */
export function loadConfig(file: string = configFilePath()): RoutingConfig {
	try {
		return sanitizeConfig(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		return {};
	}
}

let configWriteChain: Promise<void> = Promise.resolve();

/** Await pending config writes (used by tests). */
export async function flushConfigWrites(): Promise<void> {
	await configWriteChain;
}

/**
 * Persist config atomically (temp sibling + rename), serialized through a
 * write chain. Absorbs every filesystem error and resolves false on failure.
 */
export function persistConfig(file: string, config: RoutingConfig): Promise<boolean> {
	let written = false;
	configWriteChain = configWriteChain.then(async () => {
		const tmp = `${file}.tmp`;
		try {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(tmp, JSON.stringify(config, null, 2), "utf8");
			await rename(tmp, file);
			written = true;
		} catch (err) {
			written = false;
			try {
				await unlink(tmp);
			} catch {
				/* temp file may not exist */
			}
			console.warn(`[nano-gpt-provider] config persist failed: ${(err as Error).message}`);
		}
	});
	return configWriteChain.then(() => written);
}

const SOURCE_LABELS: Record<RoutingSource, string> = {
	model: "per-model override",
	config: "global persisted",
	env: "env default",
};

/** Resolve effective routing for a model: per-model > global config > env default. */
export function resolveEffectiveRouting(
	modelId: string | undefined,
	config: RoutingConfig,
	env: Record<string, string | undefined> = process.env,
): EffectiveRouting {
	const override = typeof modelId === "string" ? config.models?.[modelId] : undefined;
	const routing: EffectiveRouting = { modelId };
	if (override?.provider !== undefined) {
		routing.pin = { value: override.provider, source: "model" };
	}
	if (override?.sort !== undefined) {
		routing.sort = { value: override.sort, source: "model" };
	} else if (config.sort !== undefined) {
		routing.sort = { value: config.sort, source: "config" };
	} else {
		const envSort = normalizeProviderSort(env.NANOGPT_PROVIDER_SORT);
		if (envSort !== undefined) routing.sort = { value: envSort, source: "env" };
	}
	if (override?.caching !== undefined) {
		routing.caching = { value: override.caching, source: "model" };
	} else if (config.caching !== undefined) {
		routing.caching = { value: config.caching, source: "config" };
	} else {
		const envCaching = normalizeCachingMode(env.NANOGPT_PROVIDER_CACHING);
		if (envCaching !== undefined) routing.caching = { value: envCaching, source: "env" };
	}
	return routing;
}

/**
 * Wire fields for `before_provider_request`.
 *
 * A provider pin wins outright: only `provider.only` is emitted, so conflicting
 * routing controls never reach NanoGPT together. Otherwise `provider.sort`
 * (emitted verbatim, including `auto`/`none`/`default`, which suppress
 * NanoGPT's web-saved preferences) composes with prompt-cache routing: `on`
 * sends `caching: true`, `sticky` adds `stickyProvider: true`, `off` omits both.
 */
export function requestRoutingOverrides(routing: EffectiveRouting): RequestRoutingOverrides {
	if (routing.pin !== undefined) {
		return { provider: { only: [routing.pin.value] } };
	}
	const overrides: RequestRoutingOverrides = {};
	if (routing.sort !== undefined) overrides.provider = { sort: routing.sort.value };
	const caching = routing.caching?.value ?? "off";
	if (caching === "on") {
		overrides.caching = true;
	} else if (caching === "sticky") {
		overrides.caching = true;
		overrides.stickyProvider = true;
	}
	return overrides;
}

function formatResolved<T>(setting: ResolvedSetting<T> | undefined): string {
	return setting ? `${setting.value} (${SOURCE_LABELS[setting.source]})` : "unset";
}

/** Footer status key for the zero-token nano-gpt routing badge. */
const BADGE_KEY = "nano-gpt";

/**
 * Compact badge text for effective routing; undefined means default routing
 * (the badge is cleared). A pin takes precedence, matching request resolution,
 * so pinned models show only the provider id.
 */
function badgeText(routing: EffectiveRouting): string | undefined {
	if (routing.pin !== undefined) return `nano-gpt: ${routing.pin.value}`;
	const parts: string[] = [];
	if (routing.sort !== undefined) parts.push(`sort=${routing.sort.value}`);
	const caching = routing.caching?.value ?? "off";
	if (caching === "on") parts.push(parts.length > 0 ? "cache" : "caching");
	else if (caching === "sticky") parts.push("sticky-cache");
	if (parts.length === 0) return undefined;
	return `nano-gpt: ${parts.join("+")}`;
}

export interface ActiveModelRef {
	provider?: string;
	id?: string;
}

/** Human-readable routing status: active model, effective overrides, global defaults. */
export function formatRoutingStatus(
	active: ActiveModelRef | undefined,
	config: RoutingConfig,
	env: Record<string, string | undefined> = process.env,
): string {
	const lines: string[] = [];
	const isNanoGpt = active?.provider === "nano-gpt" && typeof active.id === "string" && active.id.trim() !== "";
	if (isNanoGpt) {
		const routing = resolveEffectiveRouting(active.id, config, env);
		lines.push(`nano-gpt routing for ${active.id}:`);
		lines.push(`  provider pin: ${formatResolved(routing.pin)}`);
		lines.push(`  sort: ${formatResolved(routing.sort)}`);
		lines.push(`  caching: ${formatResolved(routing.caching)}`);
	} else if (active?.provider !== undefined || active?.id !== undefined) {
		lines.push(
			`nano-gpt routing: active model ${active.provider ?? "unknown"}/${active.id ?? "unknown"} is not a nano-gpt model (per-model routing not applied)`,
		);
	} else {
		lines.push("nano-gpt routing: no active model");
	}
	const envSort = normalizeProviderSort(env.NANOGPT_PROVIDER_SORT);
	const envCaching = normalizeCachingMode(env.NANOGPT_PROVIDER_CACHING);
	lines.push("global defaults:");
	lines.push(
		`  sort: ${
			config.sort !== undefined
				? `${config.sort} (${SOURCE_LABELS.config})`
				: envSort !== undefined
					? `${envSort} (${SOURCE_LABELS.env} NANOGPT_PROVIDER_SORT)`
					: "unset (default)"
		}`,
	);
	lines.push(
		`  caching: ${
			config.caching !== undefined
				? `${config.caching} (${SOURCE_LABELS.config})`
				: envCaching !== undefined
					? `${envCaching} (${SOURCE_LABELS.env} NANOGPT_PROVIDER_CACHING)`
					: "unset (default)"
		}`,
	);
	return lines.join("\n");
}

export interface ArgumentCompletion {
	value: string;
	label: string;
}

const ROOT_SUBCOMMANDS = ["use", "sort", "caching", "status", "clear"] as const;

const SORT_COMPLETIONS: readonly string[] = [...PROVIDER_SORT_VALUES, "clear"];
const CACHING_COMPLETIONS: readonly string[] = [...CACHING_MODE_VALUES, "clear"];

function completeTokens(
	prefix: string,
	candidates: readonly string[],
	base: string[],
): ArgumentCompletion[] | null {
	const needle = prefix.toLowerCase();
	const matches = candidates.filter((candidate) => candidate.startsWith(needle));
	if (matches.length === 0) return null;
	return matches.map((candidate) => {
		const value = [...base, candidate].join(" ");
		return { value, label: value };
	});
}

/** Argument completions for `/nano-gpt`: subcommands, values, and flags. */
export function nanoGptArgumentCompletions(argumentPrefix: string): ArgumentCompletion[] | null {
	const raw = String(argumentPrefix ?? "").trimStart();
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
	if (!match) return completeTokens("", ROOT_SUBCOMMANDS, []);
	const first = match[1].toLowerCase();
	const hasRest = match[2] !== undefined;
	if (!hasRest) return completeTokens(first, ROOT_SUBCOMMANDS, []);

	// Split the remainder into already-typed tokens plus the token being edited;
	// a trailing space means a fresh (empty) token is being typed.
	const restRaw = match[2] ?? "";
	const endsWithSpace = /\s$/.test(restRaw);
	const tokens = restRaw.trim() === "" ? [] : restRaw.trim().split(/\s+/);
	const active = endsWithSpace ? "" : (tokens.pop() ?? "");

	if (first === "clear") return completeTokens(active, ["all"], ["clear", ...tokens]);
	if (first === "sort") {
		if (tokens.length === 0) return completeTokens(active, [...SORT_COMPLETIONS, "--model"], ["sort"]);
		if (tokens.length === 1 && tokens[0].toLowerCase() === "--model") {
			return completeTokens(active, SORT_COMPLETIONS, ["sort", "--model"]);
		}
		return null;
	}
	if (first === "caching") {
		if (tokens.length === 0) return completeTokens(active, [...CACHING_COMPLETIONS, "--global"], ["caching"]);
		if (tokens.length === 1 && tokens[0].toLowerCase() === "--global") {
			return completeTokens(active, CACHING_COMPLETIONS, ["caching", "--global"]);
		}
		return null;
	}
	return null;
}

/** Split command arguments into `--flag` tokens and the remaining value words. */
function parseRoutingArgs(rest: string): { flags: Set<string>; value: string } {
	const flags = new Set<string>();
	const words: string[] = [];
	for (const token of rest.split(/\s+/).filter((part) => part.length > 0)) {
		const lower = token.toLowerCase();
		if (lower === "--model" || lower === "--global") flags.add(lower);
		else words.push(token);
	}
	return { flags, value: words.join(" ") };
}

const PAYG_NOTICE = paygBillingNotice("sorting");
const CACHING_WARNING =
	"Warning: NanoGPT fails requests when caching: true is sent to a model with no cache-capable provider.";

/** Shared PAYG billing caveat for explicit provider selection and active sorting. */
function paygBillingNotice(action: string): string {
	return `Explicit ${action} bypasses NanoGPT subscription coverage and bills Pay-As-You-Go (PAYG) with NanoGPT's provider-selection markup (normally 5%).`;
}

function isRankingSort(sort: ProviderSort): boolean {
	return sort === "speed" || sort === "throughput" || sort === "latency" || sort === "price";
}

function describeCaching(mode: CachingMode): string {
	if (mode === "on") return "sends caching: true";
	if (mode === "sticky") return "sends caching: true and stickyProvider: true";
	return "omits caching and stickyProvider";
}

// ---------------------------------------------------------------------------
// Live provider discovery (on-demand, interactive /nano-gpt picker only)
// ---------------------------------------------------------------------------

/** Canonical API host for key-based integrations (nanoGPT docs: API Hosts). */
const API_HOST = "https://api.nano-gpt.com";

/** Abort the discovery request if NanoGPT does not answer in time. */
const DISCOVERY_TIMEOUT_MS = 10_000;

export interface ProviderPricePair {
	prompt?: number;
	completion?: number;
}

export interface DiscoveredProvider {
	provider: string;
	available: boolean;
	pricing?: ProviderPricePair;
	maxOutputTokens?: number;
	quantization?: string;
	tps?: number;
	ttftMs?: number;
	promptCaching: boolean;
}

export interface ProviderDiscovery {
	supportsProviderSelection: boolean;
	defaultPrice?: ProviderPricePair;
	providers: DiscoveredProvider[];
}

export type ProviderDiscoveryResult =
	| { ok: true; discovery: ProviderDiscovery }
	| { ok: false; error: string };

/**
 * Build `GET /api/models/<canonicalId>/providers`, encoding the full canonical
 * id as one path segment: live `api.nano-gpt.com` returns 404 for literal
 * slashes and requires `/` as `%2F`.
 */
export function buildProvidersUrl(canonicalId: string): string {
	return `${API_HOST}/api/models/${encodeURIComponent(canonicalId)}/providers`;
}

function defaultTrueFlag(value: unknown): boolean {
	return value === undefined || value === true;
}

/** Parse one price source's fields into per-million-token USD rates. */
function parsePriceFields(source: Record<string, unknown>, unit: unknown): ProviderPricePair | undefined {
	// `inputPer1kTokens` / `outputPer1kTokens` are already per-1k, so scale them
	// once and ignore `unit` (avoiding double-scaling when the outer object also
	// declares `unit: "per_1k_tokens"`).
	const inputPer1k = nonNegativeNumber(source.inputPer1kTokens);
	const outputPer1k = nonNegativeNumber(source.outputPer1kTokens);
	const prompt =
		inputPer1k !== undefined
			? inputPer1k * 1000
			: nonNegativeNumber(perMillionTokens(source.prompt ?? source.input, unit));
	const completion =
		outputPer1k !== undefined
			? outputPer1k * 1000
			: nonNegativeNumber(perMillionTokens(source.completion ?? source.output, unit));
	if (prompt === undefined && completion === undefined) return undefined;
	return { prompt, completion };
}

/**
 * Parse a price object into per-million rates. Unwraps nested
 * `effective_price` then `list_price` (used by live `effectivePricing`), then
 * falls back to the object itself, supporting `inputPer1kTokens` /
 * `outputPer1kTokens`, `{ prompt, completion, unit }`, and scalar numbers.
 */
function parsePricePair(value: unknown, outerUnit?: unknown): ProviderPricePair | undefined {
	if (typeof value === "number") {
		const prompt = nonNegativeNumber(value);
		return prompt === undefined ? undefined : { prompt };
	}
	if (!isRecord(value)) return undefined;
	const unit = value.unit ?? outerUnit;
	for (const key of ["effective_price", "list_price"] as const) {
		const nested = value[key];
		if (!isRecord(nested)) continue;
		const parsed = parsePriceFields(nested, nested.unit ?? unit);
		if (parsed !== undefined) return parsed;
	}
	return parsePriceFields(value, unit);
}

/**
 * Defensively parse the providers endpoint payload. Returns undefined only
 * when the payload is not an object; an absent, null, or non-array `providers`
 * field is treated as an empty list so fixed-route models still produce a
 * usable discovery document.
 */
export function parseProviderDiscovery(payload: unknown): ProviderDiscovery | undefined {
	if (!isRecord(payload)) return undefined;
	const rawProviders = Array.isArray(payload.providers) ? payload.providers : [];
	const providers: DiscoveredProvider[] = [];
	for (const raw of rawProviders) {
		if (!isRecord(raw)) continue;
		if (typeof raw.provider !== "string" || raw.provider.trim() === "") continue;
		const features = isRecord(raw.features) ? raw.features : undefined;
		const quantization =
			typeof raw.quantization === "string" && raw.quantization.trim() !== ""
				? raw.quantization.trim()
				: undefined;
		providers.push({
			provider: raw.provider.trim(),
			// Absent flags default true; explicit true/false win; malformed values fail closed.
			available: defaultTrueFlag(raw.available),
			pricing: parsePricePair(raw.effectivePricing) ?? parsePricePair(raw.pricing),
			maxOutputTokens: positiveNumber(raw.maxOutputTokens),
			quantization,
			tps: positiveNumber(raw.tps),
			ttftMs: nonNegativeNumber(raw.ttftMs),
			promptCaching: features?.promptCaching === true || raw.supportsPromptCaching === true,
		});
	}
	return {
		// Absent flag means selectable; false or malformed values mean fixed route.
		supportsProviderSelection: defaultTrueFlag(payload.supportsProviderSelection),
		defaultPrice: parsePricePair(payload.defaultPrice),
		providers,
	};
}

function formatNumber(value: number): string {
	return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
}

/**
 * One picker row: id, live pricing, prompt-cache support, TPS, TTFT,
 * quantization, and max output only when it is lower than the catalog cap.
 */
export function formatProviderOption(provider: DiscoveredProvider, catalogMaxTokens?: number): string {
	const parts: string[] = [provider.provider];
	const price = provider.pricing;
	if (price !== undefined) {
		const { prompt, completion } = price;
		if (prompt !== undefined && completion !== undefined) {
			parts.push(`$${formatNumber(prompt)}/$${formatNumber(completion)} per 1M`);
		} else if (prompt !== undefined) {
			parts.push(`$${formatNumber(prompt)} in per 1M`);
		} else if (completion !== undefined) {
			parts.push(`$${formatNumber(completion)} out per 1M`);
		}
	}
	parts.push(`prompt-cache: ${provider.promptCaching ? "yes" : "no"}`);
	if (provider.tps !== undefined) parts.push(`${formatNumber(provider.tps)} tps`);
	if (provider.ttftMs !== undefined) parts.push(`${formatNumber(provider.ttftMs)} ms TTFT`);
	if (provider.quantization !== undefined) parts.push(`quant ${provider.quantization}`);
	if (
		provider.maxOutputTokens !== undefined &&
		catalogMaxTokens !== undefined &&
		provider.maxOutputTokens < catalogMaxTokens
	) {
		parts.push(`max out ${provider.maxOutputTokens}`);
	}
	return parts.join(" · ");
}

export interface ProviderDiscoveryOptions {
	apiKey?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

/**
 * Fetch live upstream providers for one model. Every failure mode (non-OK,
 * network throw, timeout/abort, malformed JSON, unexpected shape) resolves to
 * an `{ ok: false, error }` value so nothing throws into the agent loop.
 */
export async function discoverProviders(
	canonicalId: string,
	options: ProviderDiscoveryOptions = {},
): Promise<ProviderDiscoveryResult> {
	const url = buildProvidersUrl(canonicalId);
	const controller = new AbortController();
	const external = options.signal;
	const forwardAbort = () => controller.abort();
	if (external !== undefined) {
		if (external.aborted) controller.abort();
		else external.addEventListener("abort", forwardAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
	const key = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
	try {
		const response = await fetch(url, {
			method: "GET",
			signal: controller.signal,
			headers: key !== "" ? { Authorization: `Bearer ${key}` } : {},
		});
		if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			return { ok: false, error: "malformed JSON response" };
		}
		const discovery = parseProviderDiscovery(payload);
		if (discovery === undefined) return { ok: false, error: "unexpected response shape" };
		return { ok: true, discovery };
	} catch (err) {
		if (controller.signal.aborted) return { ok: false, error: "request timed out or was aborted" };
		const message = err instanceof Error && err.message !== "" ? err.message : "network error";
		return { ok: false, error: message };
	} finally {
		clearTimeout(timer);
		external?.removeEventListener?.("abort", forwardAbort);
	}
}

export default function (pi: ExtensionAPI) {
	// Last successfully discovered catalog. Re-published when a later refresh
	// fails, so a transient error never empties the model list.
	let lastKnown: NanoGptModelConfig[] = [];

	let config: RoutingConfig = loadConfig();
	let currentCtx: ExtensionContext | undefined;

	async function commitConfig(next: RoutingConfig): Promise<boolean> {
		const saved = await persistConfig(configFilePath(), next);
		if (saved) config = next;
		return saved;
	}

	function notify(
		ctx: ExtensionCommandContext,
		message: string,
		type: "info" | "warning" | "error" = "info",
	): void {
		try {
			ctx.ui.notify(message, type);
		} catch {
			/* absorb UI failures */
		}
	}

	/** Status UI is optional and must never throw into the agent loop. */
	function setBadgeStatus(ctx: ExtensionContext | undefined, text: string | undefined): void {
		if (!ctx?.hasUI) return;
		const ui = ctx.ui;
		if (!ui || typeof ui.setStatus !== "function") return;
		try {
			ui.setStatus(BADGE_KEY, text);
		} catch {
			/* absorb status UI failures */
		}
	}

	/** Sync the footer badge from the active model and current routing config. */
	function refreshBadge(modelOverride?: ActiveModelRef): void {
		const ctx = currentCtx;
		if (!ctx?.hasUI) return;
		const model = modelOverride ?? ctx.model;
		let text: string | undefined;
		if (model?.provider === "nano-gpt" && typeof model.id === "string" && model.id.trim() !== "") {
			text = badgeText(resolveEffectiveRouting(model.id, config, process.env));
		}
		setBadgeStatus(ctx, text);
	}

	/** Clear the footer badge unconditionally (shutdown). */
	function clearBadge(ctx: ExtensionContext | undefined): void {
		setBadgeStatus(ctx, undefined);
	}

	function activeNanoGptModel(ctx: ExtensionCommandContext): { id: string } | undefined {
		const model = ctx?.model;
		if (!model || model.provider !== "nano-gpt") return undefined;
		if (typeof model.id !== "string" || model.id.trim() === "") return undefined;
		return { id: model.id };
	}

	async function handleUse(rest: string, ctx: ExtensionCommandContext): Promise<void> {
		const modelId = activeNanoGptModel(ctx)?.id;
		if (modelId === undefined) {
			const provider = ctx?.model?.provider;
			notify(
				ctx,
				provider === undefined
					? "No active model — switch to a nano-gpt model before pinning a provider."
					: `Active model provider is "${provider}", not nano-gpt — no provider pin saved.`,
				"warning",
			);
			return;
		}
		const providerId = rest.trim();
		if (providerId === "") {
			notify(ctx, "Usage: /nano-gpt use <provider-id> (provider id must not be empty).", "warning");
			return;
		}
		const existing = config.models?.[modelId] ?? {};
		const next = sanitizeConfig({
			...config,
			models: { ...(config.models ?? {}), [modelId]: { ...existing, provider: providerId } },
		});
		const saved = await commitConfig(next);
		if (!saved) {
			notify(
				ctx,
				`Could not save provider pin "${providerId}" for ${modelId} — configuration file is unwritable.`,
				"error",
			);
			return;
		}
		notify(
			ctx,
			`Pinned nano-gpt model ${modelId} to provider "${providerId}". ${paygBillingNotice("provider selection")}`,
			"warning",
		);
		refreshBadge();
	}

	async function showRouting(ctx: ExtensionCommandContext): Promise<void> {
		const model = ctx?.model;
		const text = formatRoutingStatus(
			model ? { provider: model.provider, id: model.id } : undefined,
			config,
			process.env,
		);
		notify(ctx, text, "info");
	}

	// --- interactive /nano-gpt picker (on-demand discovery) -------------------

	/**
	 * Resolve the discovery credential: Pi's model registry first, then the
	 * NANOGPT_API_KEY env fallback. Registry access is optional and guarded — a
	 * missing or rejecting registry must never block the env fallback.
	 */
	async function resolveDiscoveryKey(ctx: ExtensionCommandContext): Promise<string | undefined> {
		const registry = (ctx as { modelRegistry?: { getApiKeyForProvider?: (provider: string) => unknown } } | undefined)
			?.modelRegistry;
		const resolver = registry?.getApiKeyForProvider;
		if (typeof resolver === "function") {
			try {
				const resolved = await resolver.call(registry, "nano-gpt");
				if (typeof resolved === "string" && resolved.trim() !== "") return resolved.trim();
			} catch {
				/* fall through to the env fallback */
			}
		}
		const envKey = process.env.NANOGPT_API_KEY;
		return typeof envKey === "string" && envKey.trim() !== "" ? envKey.trim() : undefined;
	}

	/** Show a select dialog; cancellation (undefined) and UI errors resolve undefined. */
	async function safeSelect(
		ctx: ExtensionCommandContext,
		title: string,
		options: string[],
	): Promise<string | undefined> {
		try {
			const choice = await ctx.ui.select(title, options);
			return typeof choice === "string" ? choice : undefined;
		} catch {
			return undefined;
		}
	}

	type MenuAction =
		| { kind: "pin"; provider: string }
		| { kind: "auto" }
		| { kind: "sort" }
		| { kind: "caching" }
		| { kind: "status" };

	/** Clear only the active model's provider pin, keeping its sort/caching overrides. */
	async function clearPin(modelId: string, ctx: ExtensionCommandContext): Promise<void> {
		const saved = await commitConfig(withModelEntry(modelId, ({ provider: _provider, ...keep }) => keep));
		if (!saved) {
			notify(ctx, `Could not clear provider pin for ${modelId} — configuration file is unwritable.`, "error");
			return;
		}
		notify(ctx, `Cleared provider pin for nano-gpt model ${modelId} — back to Auto routing.`, "info");
		refreshBadge();
	}

	/** Nested sort menu: per-model and global values plus clear, routed through handleSort. */
	async function runSortMenu(ctx: ExtensionCommandContext, modelId: string): Promise<void> {
		const entries: Array<{ label: string; args: string }> = [];
		for (const value of PROVIDER_SORT_VALUES) {
			entries.push({ label: `Model sort: ${value}`, args: `--model ${value}` });
		}
		entries.push({ label: "Model sort: clear", args: "--model clear" });
		for (const value of PROVIDER_SORT_VALUES) {
			entries.push({ label: `Global sort: ${value}`, args: value });
		}
		entries.push({ label: "Global sort: clear", args: "clear" });
		const choice = await safeSelect(
			ctx,
			`nano-gpt provider.sort for ${modelId}`,
			entries.map((entry) => entry.label),
		);
		const picked = entries.find((entry) => entry.label === choice);
		if (picked === undefined) return;
		await handleSort(picked.args, ctx);
	}

	/** Nested caching menu: per-model and global modes plus clear, routed through handleCaching. */
	async function runCachingMenu(ctx: ExtensionCommandContext, modelId: string): Promise<void> {
		const entries: Array<{ label: string; args: string }> = [];
		for (const mode of CACHING_MODE_VALUES) {
			entries.push({ label: `Model caching: ${mode}`, args: mode });
		}
		entries.push({ label: "Model caching: clear", args: "clear" });
		for (const mode of CACHING_MODE_VALUES) {
			entries.push({ label: `Global caching: ${mode}`, args: `--global ${mode}` });
		}
		entries.push({ label: "Global caching: clear", args: "--global clear" });
		const choice = await safeSelect(
			ctx,
			`nano-gpt prompt-cache routing for ${modelId}`,
			entries.map((entry) => entry.label),
		);
		const picked = entries.find((entry) => entry.label === choice);
		if (picked === undefined) return;
		await handleCaching(picked.args, ctx);
	}

	async function runMenuAction(action: MenuAction, ctx: ExtensionCommandContext, modelId: string): Promise<void> {
		switch (action.kind) {
			case "pin":
				await handleUse(action.provider, ctx);
				return;
			case "auto":
				await clearPin(modelId, ctx);
				return;
			case "sort":
				await runSortMenu(ctx, modelId);
				return;
			case "caching":
				await runCachingMenu(ctx, modelId);
				return;
			case "status":
				await showRouting(ctx);
				return;
		}
	}

	/**
	 * `/nano-gpt` with no arguments: interactive picker on a nano-gpt model in UI
	 * mode; otherwise a clean status report. Discovery only runs here — never at
	 * startup, in lifecycle handlers, or inside `refreshModels`.
	 */
	async function handlePicker(ctx: ExtensionCommandContext): Promise<void> {
		const active = activeNanoGptModel(ctx);
		const ui = ctx?.ui;
		if (!ctx?.hasUI || active === undefined || typeof ui?.select !== "function") {
			await showRouting(ctx);
			return;
		}
		const modelId = active.id;
		const catalogMaxTokens = positiveNumber(ctx.model?.maxTokens);
		const discovery = await discoverProviders(modelId, {
			apiKey: await resolveDiscoveryKey(ctx),
			signal: ctx.signal,
		});
		if (!discovery.ok) {
			notify(
				ctx,
				`Could not load upstream providers for nano-gpt model ${modelId}: ${discovery.error}. Showing current routing status instead.`,
				"warning",
			);
			await showRouting(ctx);
			return;
		}
		const result = discovery.discovery;
		const entries: Array<{ label: string; action: MenuAction }> = [];
		if (!result.supportsProviderSelection) {
			notify(
				ctx,
				`nano-gpt model ${modelId} runs on a fixed upstream route (provider selection is not available) — provider pins are not offered. Sort, caching, and status remain available.`,
				"info",
			);
			entries.push({ label: "Sort…", action: { kind: "sort" } });
			entries.push({ label: "Caching…", action: { kind: "caching" } });
			entries.push({ label: "Status", action: { kind: "status" } });
		} else {
			const available = result.providers.filter((provider) => provider.available);
			if (available.length === 0) {
				notify(ctx, `No available upstream providers were reported for nano-gpt model ${modelId}.`, "warning");
			}
			for (const provider of available) {
				entries.push({
					label: formatProviderOption(provider, catalogMaxTokens),
					action: { kind: "pin", provider: provider.provider },
				});
			}
			entries.push({ label: "Auto (clear pin)", action: { kind: "auto" } });
			entries.push({ label: "Sort…", action: { kind: "sort" } });
			entries.push({ label: "Caching…", action: { kind: "caching" } });
		}
		const defaultPrice = result.defaultPrice;
		const priceHint =
			defaultPrice?.prompt !== undefined && defaultPrice?.completion !== undefined
				? ` (default $${formatNumber(defaultPrice.prompt)}/$${formatNumber(defaultPrice.completion)} per 1M)`
				: "";
		const choice = await safeSelect(
			ctx,
			result.supportsProviderSelection
				? `nano-gpt upstream providers for ${modelId}${priceHint}`
				: `nano-gpt routing for ${modelId} (fixed upstream route)`,
			entries.map((entry) => entry.label),
		);
		const picked = entries.find((entry) => entry.label === choice);
		if (picked === undefined) return;
		await runMenuAction(picked.action, ctx, modelId);
	}

	function persistFailed(ctx: ExtensionCommandContext, what: string): void {
		notify(ctx, `Could not save ${what} — configuration file is unwritable.`, "error");
	}

	/** Build the next config with one model entry patched, pruning empty entries. */
	function withModelEntry(
		modelId: string,
		patch: (entry: ModelOverride) => ModelOverride,
	): RoutingConfig {
		const models = { ...(config.models ?? {}) };
		const patched = patch({ ...(models[modelId] ?? {}) });
		if (Object.keys(patched).length === 0) delete models[modelId];
		else models[modelId] = patched;
		return sanitizeConfig({ ...config, models });
	}

	function requireModelId(ctx: ExtensionCommandContext, action: string): string | undefined {
		const modelId = activeNanoGptModel(ctx)?.id;
		if (modelId === undefined) {
			const provider = ctx?.model?.provider;
			notify(
				ctx,
				provider === undefined
					? `No active model — switch to a nano-gpt model before ${action}.`
					: `Active model provider is "${provider}", not nano-gpt — cannot ${action}.`,
				"warning",
			);
		}
		return modelId;
	}

	async function handleSort(rest: string, ctx: ExtensionCommandContext): Promise<void> {
		const { flags, value } = parseRoutingArgs(rest);
		const perModel = flags.has("--model");
		const lower = value.trim().toLowerCase();
		// Show current routing when no value is supplied.
		if (lower === "") {
			if (perModel && activeNanoGptModel(ctx) === undefined) {
				requireModelId(ctx, "showing its sort override");
				return;
			}
			await showRouting(ctx);
			return;
		}
		if (perModel) {
			const modelId = requireModelId(ctx, "setting its sort override");
			if (modelId === undefined) return;
			if (lower === "clear") {
				const saved = await commitConfig(withModelEntry(modelId, ({ sort: _sort, ...keep }) => keep));
				if (!saved) {
					persistFailed(ctx, `cleared sort override for ${modelId}`);
					return;
				}
				notify(
					ctx,
					`Cleared provider.sort override for nano-gpt model ${modelId} — falls back to the global persisted sort, then env default NANOGPT_PROVIDER_SORT, or unset.`,
					"info",
				);
				refreshBadge();
				return;
			}
			const sort = normalizeProviderSort(value);
			if (sort === undefined) {
				notify(
					ctx,
					`Invalid provider.sort value "${value.trim()}" — use one of ${PROVIDER_SORT_VALUES.join(", ")} or clear.`,
					"warning",
				);
				return;
			}
			const saved = await commitConfig(withModelEntry(modelId, (entry) => ({ ...entry, sort })));
			if (!saved) {
				persistFailed(ctx, `provider.sort "${sort}" for ${modelId}`);
				return;
			}
			if (isRankingSort(sort)) {
				notify(
					ctx,
					`Set provider.sort for nano-gpt model ${modelId} to "${sort}". ${PAYG_NOTICE}`,
					"warning",
				);
			} else {
				notify(
					ctx,
					`Set provider.sort for nano-gpt model ${modelId} to "${sort}" (sent verbatim, suppressing NanoGPT web-saved preferences).`,
					"info",
				);
			}
			refreshBadge();
			return;
		}
		if (lower === "clear") {
			const { sort: _sort, ...restConfig } = config;
			const saved = await commitConfig(sanitizeConfig(restConfig));
			if (!saved) {
				persistFailed(ctx, "cleared global provider.sort");
				return;
			}
			notify(
				ctx,
				"Cleared global provider.sort — falls back to env default NANOGPT_PROVIDER_SORT, or unset (omits provider on the wire).",
				"info",
			);
			refreshBadge();
			return;
		}
		const sort = normalizeProviderSort(value);
		if (sort === undefined) {
			notify(
				ctx,
				`Invalid provider.sort value "${value.trim()}" — use one of ${PROVIDER_SORT_VALUES.join(", ")} or clear.`,
				"warning",
			);
			return;
		}
		const saved = await commitConfig(sanitizeConfig({ ...config, sort }));
		if (!saved) {
			persistFailed(ctx, `global provider.sort "${sort}"`);
			return;
		}
		if (isRankingSort(sort)) {
			notify(ctx, `Set global provider.sort to "${sort}". ${PAYG_NOTICE}`, "warning");
		} else {
			notify(
				ctx,
				`Set global provider.sort to "${sort}" (sent verbatim, suppressing NanoGPT web-saved preferences).`,
				"info",
			);
		}
		refreshBadge();
	}

	async function handleCaching(rest: string, ctx: ExtensionCommandContext): Promise<void> {
		const { flags, value } = parseRoutingArgs(rest);
		const isGlobal = flags.has("--global");
		const lower = value.trim().toLowerCase();
		if (lower === "") {
			if (!isGlobal && activeNanoGptModel(ctx) === undefined) {
				requireModelId(ctx, "showing its caching override");
				return;
			}
			await showRouting(ctx);
			return;
		}
		const mode = lower === "clear" ? undefined : normalizeCachingMode(value);
		if (lower !== "clear" && mode === undefined) {
			notify(
				ctx,
				`Invalid caching mode "${value.trim()}" — use off, on, sticky, or clear.`,
				"warning",
			);
			return;
		}
		if (isGlobal) {
			if (mode === undefined) {
				const { caching: _caching, ...restConfig } = config;
				const saved = await commitConfig(sanitizeConfig(restConfig));
				if (!saved) {
					persistFailed(ctx, "cleared global caching");
					return;
				}
				notify(
					ctx,
					"Cleared global prompt-cache routing — falls back to env default NANOGPT_PROVIDER_CACHING, or off.",
					"info",
				);
				refreshBadge();
				return;
			}
			const saved = await commitConfig(sanitizeConfig({ ...config, caching: mode }));
			if (!saved) {
				persistFailed(ctx, `global caching "${mode}"`);
				return;
			}
			const summary = describeCaching(mode);
			if (mode === "on" || mode === "sticky") {
				notify(ctx, `Set global prompt-cache routing to "${mode}" (${summary}). ${CACHING_WARNING}`, "warning");
			} else {
				notify(ctx, `Set global prompt-cache routing to "off" (${summary}).`, "info");
			}
			refreshBadge();
			return;
		}
		const modelId = requireModelId(ctx, "setting its caching override");
		if (modelId === undefined) return;
		if (mode === undefined) {
			const saved = await commitConfig(withModelEntry(modelId, ({ caching: _caching, ...keep }) => keep));
			if (!saved) {
				persistFailed(ctx, `cleared caching override for ${modelId}`);
				return;
			}
			notify(
				ctx,
				`Cleared prompt-cache routing override for nano-gpt model ${modelId} — falls back to the global persisted setting, then env default NANOGPT_PROVIDER_CACHING, or off.`,
				"info",
			);
			refreshBadge();
			return;
		}
		const saved = await commitConfig(withModelEntry(modelId, (entry) => ({ ...entry, caching: mode })));
		if (!saved) {
			persistFailed(ctx, `prompt-cache routing "${mode}" for ${modelId}`);
			return;
		}
		notify(
			ctx,
			`Set prompt-cache routing for nano-gpt model ${modelId} to "${mode}" (${describeCaching(mode)}).`,
			mode === "off" ? "info" : "warning",
		);
		refreshBadge();
	}

	async function handleClear(rest: string, ctx: ExtensionCommandContext): Promise<void> {
		const target = rest.trim().toLowerCase();
		if (target === "all") {
			const saved = await commitConfig({});
			if (!saved) {
				notify(
					ctx,
					"Could not save cleared routing config — configuration file is unwritable.",
					"error",
				);
				return;
			}
			notify(ctx, "Cleared all persisted nano-gpt routing overrides.", "info");
			refreshBadge();
			return;
		}
		if (target !== "") {
			notify(ctx, `Unknown /nano-gpt clear target "${rest.trim()}" — use clear or clear all.`, "warning");
			return;
		}
		const modelId = activeNanoGptModel(ctx)?.id;
		if (modelId === undefined) {
			notify(ctx, "Clear requires an active nano-gpt model — switch to one before clearing its overrides.", "warning");
			return;
		}
		const hadOverrides = config.models?.[modelId] !== undefined;
		const models = { ...(config.models ?? {}) };
		delete models[modelId];
		const next = sanitizeConfig({ ...config, models });
		const saved = await commitConfig(next);
		if (!saved) {
			notify(
				ctx,
				`Could not save cleared overrides for ${modelId} — configuration file is unwritable.`,
				"error",
			);
			return;
		}
		notify(
			ctx,
			hadOverrides
				? `Cleared routing overrides for nano-gpt model ${modelId}.`
				: `No routing overrides to clear for nano-gpt model ${modelId}.`,
			"info",
		);
		refreshBadge();
	}

	async function handleStatus(rest: string, ctx: ExtensionCommandContext): Promise<void> {
		if (rest.trim() !== "") {
			notify(ctx, "Usage: /nano-gpt status (takes no arguments).", "warning");
			return;
		}
		await showRouting(ctx);
	}

	pi.registerCommand("nano-gpt", {
		description:
			"Inspect and control nano-gpt routing: /nano-gpt (interactive provider picker) | use <provider-id> | sort [value|clear] [--model] | caching [off|on|sticky|clear] [--global] | status | clear [all]",
		getArgumentCompletions: (argumentPrefix: string) => nanoGptArgumentCompletions(argumentPrefix),
		handler: async (rawArgs, ctx) => {
			currentCtx = ctx;
			const raw = String(rawArgs ?? "").trim();
			if (raw === "") {
				await handlePicker(ctx);
				return;
			}
			const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
			const sub = (match?.[1] ?? "").toLowerCase();
			const rest = (match?.[2] ?? "").trim();
			switch (sub) {
				case "use":
					await handleUse(rest, ctx);
					return;
				case "sort":
					await handleSort(rest, ctx);
					return;
				case "caching":
					await handleCaching(rest, ctx);
					return;
				case "status":
					await handleStatus(rest, ctx);
					return;
				case "clear":
					await handleClear(rest, ctx);
					return;
				default:
					notify(
						ctx,
						`Unknown /nano-gpt subcommand "${sub}" — use use <provider-id>, sort, caching, status, or clear [all].`,
						"warning",
					);
			}
		},
	});

	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx?.model;
		if (model?.provider !== "nano-gpt") return undefined;
		const modelId = typeof model.id === "string" && model.id.trim() !== "" ? model.id : undefined;
		if (modelId === undefined) return undefined;
		const payload = event?.payload;
		if (!isRecord(payload) || typeof payload.model !== "string" || payload.model !== modelId) {
			return undefined;
		}
		const routing = resolveEffectiveRouting(modelId, config, process.env);
		const overrides = requestRoutingOverrides(routing);
		if (Object.keys(overrides).length === 0) return undefined;
		return { ...payload, ...overrides };
	});

	pi.on("session_start", (_event, ctx) => {
		config = loadConfig();
		currentCtx = ctx;
		refreshBadge();
	});

	pi.on("model_select", (event, ctx) => {
		currentCtx = ctx;
		const model = (event as { model?: ActiveModelRef } | undefined)?.model ?? ctx?.model;
		refreshBadge(model);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const target = ctx ?? currentCtx;
		clearBadge(target);
		if (currentCtx !== undefined && currentCtx !== target) clearBadge(currentCtx);
		currentCtx = undefined;
	});

	pi.registerProvider("nano-gpt", {
		name: "nanoGPT",
		baseUrl: BASE_URL,
		api: "openai-completions",
		// pi resolves auth: auth.json "nano-gpt" credential wins, env is the fallback.
		apiKey: "$NANOGPT_API_KEY",
		models: [],
		refreshModels: async (context) => {
			const restored = modelsFromStored(context.stored?.models);
			if (restored.length > 0) lastKnown = restored;

			// Offline/cache-only initialization: serve the persisted snapshot.
			if (!context.allowNetwork) return lastKnown;

			// A fresh snapshot is reused unless the caller explicitly forces a refresh.
			const checkedAt = finiteNumber(context.stored?.checkedAt);
			if (!context.force && checkedAt !== undefined && Date.now() - checkedAt < CATALOG_TTL_MS && lastKnown.length > 0) {
				return lastKnown;
			}

			// The network phase only runs once pi resolved a credential; prefer it
			// over the env fallback so a `/login nano-gpt` key is always used.
			const storedKey = (context.credential as { key?: unknown } | undefined)?.key;
			const key =
				typeof storedKey === "string" && storedKey.length > 0 ? storedKey : (process.env.NANOGPT_API_KEY ?? "");

			try {
				const response = await fetch(buildModelsUrl(), {
					signal: context.signal,
					headers: key ? { Authorization: `Bearer ${key}` } : {},
				});
				if (!response.ok) return lastKnown;

				const payload = (await response.json()) as { data?: unknown } | null;
				const records = payload?.data;
				if (!Array.isArray(records)) return lastKnown;

				const models = records
					.map((record) => mapNanoGptModel(record as NanoGptRawModel))
					.filter((model): model is NanoGptModelConfig => model !== undefined);

				// An empty catalog is treated as a bad response, not as "no models":
				// the endpoint always returns the visible text catalog.
				if (models.length === 0) return lastKnown;

				lastKnown = models;
				await context.publish({
					persist: { models: withProviderMetadata(models), checkedAt: Date.now() },
				});
				return models;
			} catch {
				// Network failure or unparsable response: keep the last-known list;
				// a later refresh retries. No synthetic fallback model — a phantom
				// "auto-model" that fails on every call is worse than no models.
				return lastKnown;
			}
		},
	});
}
