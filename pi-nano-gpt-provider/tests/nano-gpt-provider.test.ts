/**
 * Functional tests for pi-nano-gpt-provider.
 * Run: node --experimental-strip-types tests/nano-gpt-provider.test.ts
 *
 * Covers detailed-catalog mapping (capabilities, context/output limits, at-cost
 * pricing including per-1k cache rates), snapshot persistence and restore,
 * catalog sort selection, every refresh failure path, routing config and the
 * /nano-gpt command spine, provider.sort and prompt-cache routing, the
 * zero-token footer badge, and live provider discovery with the interactive
 * picker — all against a stubbed fetch, no pi runtime needed, no network.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import nanoGptProvider, {
	buildModelsUrl,
	buildProvidersUrl,
	discoverProviders,
	formatProviderOption,
	mapNanoGptModel,
	modelsFromStored,
	parseProviderDiscovery,
	requestedSort,
} from "../src/nano-gpt-provider.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = "") {
	if (cond) {
		pass++;
		console.log(`  ok  ${name}`);
	} else {
		fail++;
		console.log(`FAIL  ${name} ${extra}`);
	}
}

// --- 1. sort selection -------------------------------------------------------
console.log("\n== sort selection ==");

{
	check("unspecified -> favorites", requestedSort("favorites") === "favorites");
	check("mostused (case/space insensitive)", requestedSort("  MOSTUSED ") === "mostused");
	check("none -> none", requestedSort("none") === "none");
	check("off -> none", requestedSort("off") === "none");
	check("empty -> none", requestedSort("") === "none");
	check("unknown -> favorites default", requestedSort("sometimes") === "favorites");

	const fav = new URL(buildModelsUrl("favorites"));
	check("URL uses canonical host", fav.origin === "https://api.nano-gpt.com");
	check("URL path", fav.pathname === "/api/v1/models");
	check("URL requests detailed", fav.searchParams.get("detailed") === "true");
	check("URL requests favorites", fav.searchParams.get("sort") === "favorites");

	const none = new URL(buildModelsUrl("none"));
	check("no sort param when disabled", !none.searchParams.has("sort"));

	const oldEnv = process.env.NANOGPT_MODEL_SORT;
	process.env.NANOGPT_MODEL_SORT = "mostused";
	check("env override mostused", new URL(buildModelsUrl()).searchParams.get("sort") === "mostused");
	process.env.NANOGPT_MODEL_SORT = "none";
	check("env override none drops sort", !new URL(buildModelsUrl()).searchParams.has("sort"));
	if (oldEnv === undefined) delete process.env.NANOGPT_MODEL_SORT;
	else process.env.NANOGPT_MODEL_SORT = oldEnv;
}

// --- 2. detailed record mapping ---------------------------------------------
console.log("\n== detailed record mapping ==");

{
	const mapped = mapNanoGptModel({
		id: "anthropic/claude-sonnet-5",
		name: "Claude Sonnet 5",
		context_length: 1_000_000,
		max_output_tokens: 128_000,
		architecture: { input_modalities: ["text", "image"] },
		capabilities: { vision: true, reasoning: false },
		pricing: {
			prompt: 2,
			completion: 10,
			cacheReadInputPer1kTokens: 0.0002,
			cacheWriteInputPer1kTokens: 0.0025,
			unit: "per_million_tokens",
		},
	});
	check("id + name", mapped?.id === "anthropic/claude-sonnet-5" && mapped.name === "Claude Sonnet 5");
	check("context window from catalog", mapped?.contextWindow === 1_000_000);
	check("max output from catalog", mapped?.maxTokens === 128_000);
	check("vision -> image input", JSON.stringify(mapped?.input) === '["text","image"]');
	check("reasoning flag false", mapped?.reasoning === false);
	check("chat discriminator set", mapped?.type === "chat");
	check("input price per million", mapped?.cost.input === 2);
	check("output price per million", mapped?.cost.output === 10);
	check("cache read per-1k scaled to per-million", mapped?.cost.cacheRead === 0.2);
	check("cache write per-1k scaled to per-million", mapped?.cost.cacheWrite === 2.5);
}

{
	const mapped = mapNanoGptModel({
		id: "z-ai/glm-5.3:thinking",
		context_length: null,
		max_output_tokens: null,
		architecture: { input_modalities: ["text", "video", "audio"] },
		capabilities: {},
		pricing: { prompt: 0.5, completion: 1.5 },
	});
	check("thinking suffix -> reasoning", mapped?.reasoning === true);
	check("non-image modalities filtered", JSON.stringify(mapped?.input) === '["text"]');
	check("missing context -> default 128k", mapped?.contextWindow === 128_000);
	check("missing max output -> default 8192", mapped?.maxTokens === 8192);
	check("absent cache rates fall back to input", mapped?.cost.cacheRead === 0.5 && mapped?.cost.cacheWrite === 0.5);
	check("name falls back to id", mapped?.name === "z-ai/glm-5.3:thinking");
}

{
	const mapped = mapNanoGptModel({
		id: "vision/fallback",
		architecture: null,
		capabilities: { vision: true, reasoning: true },
		pricing: { prompt: 1, completion: 2, unit: "per_1k_tokens" },
	});
	check("vision flag falls back when architecture missing", JSON.stringify(mapped?.input) === '["text","image"]');
	check("reasoning capability flag honoured", mapped?.reasoning === true);
	check("per-1k pricing unit scaled", mapped?.cost.input === 1000 && mapped?.cost.output === 2000);
}

{
	const mapped = mapNanoGptModel({ id: "clamped/model", context_length: 32_768, max_output_tokens: 65_536, pricing: null });
	check("max output clamped to context", mapped?.maxTokens === 32_768);
	check("missing pricing -> zero cost", mapped?.cost.input === 0 && mapped?.cost.output === 0 && mapped?.cost.cacheRead === 0);
	check("missing id rejected", mapNanoGptModel({ name: "ghost" }) === undefined);
	check("empty id rejected", mapNanoGptModel({ id: "" }) === undefined);
}

// --- 3. persisted snapshot restore ------------------------------------------
console.log("\n== snapshot restore ==");

{
	const restored = modelsFromStored([
		{
			id: "anthropic/claude-sonnet-5",
			name: "Claude Sonnet 5",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			// Stored metadata must never leak into the live config.
			provider: "nano-gpt",
			api: "openai-completions",
			baseUrl: "https://old.example/api/v1",
		},
		{ id: "", name: "broken" },
		{ id: "minimal/model", cost: null },
	]);
	check("invalid stored ids skipped", restored.length === 2);
	check("stored fields preserved", restored[0].id === "anthropic/claude-sonnet-5" && restored[0].contextWindow === 1_000_000);
	check("stored metadata stripped", !("baseUrl" in restored[0]) && !("provider" in restored[0]) && !("api" in restored[0]));
	check("stored input preserved", JSON.stringify(restored[0].input) === '["text","image"]');
	check("restored entries are chat", restored[0].type === "chat");
	check("minimal stored entry gets defaults", restored[1].contextWindow === 128_000 && restored[1].maxTokens === 8192);
	check("undefined stored -> empty", modelsFromStored(undefined).length === 0);
}

// --- 4. refresh behavior -----------------------------------------------------
console.log("\n== refresh behavior ==");

const BASE = "https://api.nano-gpt.com/api/v1";

const CATALOG = {
	object: "list",
	data: [
		{
			id: "openai/gpt-5.6-sol",
			name: "GPT 5.6 Sol",
			context_length: 128_000,
			max_output_tokens: 16_384,
			architecture: { input_modalities: ["text", "image"] },
			capabilities: { reasoning: true, vision: true, tool_calling: true },
			pricing: {
				prompt: 2.5,
				completion: 10,
				cacheReadInputPer1kTokens: 0.00025,
				unit: "per_million_tokens",
			},
		},
		{
			id: "meta/llama-3.3-70b",
			name: "Llama 3.3 70B",
			context_length: 128_000,
			max_output_tokens: null,
			architecture: { input_modalities: ["text"] },
			capabilities: { reasoning: false, vision: false },
			pricing: { prompt: 0.1, completion: 0.2, unit: "per_million_tokens" },
		},
	],
};

let fetchCalls: Array<{ url: string; init: any }> = [];
function stubFetch(handler: (url: string, init: any) => any) {
	const original = globalThis.fetch;
	fetchCalls = [];
	globalThis.fetch = (async (input: any, init: any) => {
		fetchCalls.push({ url: String(input), init });
		return handler(String(input), init);
	}) as typeof fetch;
	return () => {
		globalThis.fetch = original;
	};
}

function jsonResponse(payload: unknown, status = 200) {
	return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function makeContext(overrides: Record<string, unknown> = {}) {
	return {
		allowNetwork: true,
		force: false,
		signal: new AbortController().signal,
		stored: undefined,
		publish: async () => true,
		...overrides,
	} as any;
}

function registerProvider() {
	let config: any;
	const pi = {
		registerProvider: (_name: string, providerConfig: any) => {
			config = providerConfig;
		},
		registerCommand: () => {},
		on: () => () => {},
	};
	nanoGptProvider(pi as any);
	return config;
}

const config = registerProvider();
check(
	"provider registration uses canonical host",
	config.name === "nanoGPT" &&
		config.baseUrl === BASE &&
		config.api === "openai-completions" &&
		config.apiKey === "$NANOGPT_API_KEY",
);

// Offline init restores the persisted snapshot (and strips stale metadata).
{
	const stored = {
		models: [
			{
				id: "anthropic/claude-sonnet-5",
				name: "Claude Sonnet 5",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				provider: "nano-gpt",
				api: "openai-completions",
				baseUrl: "https://old.example/api/v1",
			},
		],
		checkedAt: Date.now(),
	};
	const restored = await config.refreshModels(makeContext({ allowNetwork: false, stored }));
	check("offline restores stored snapshot", restored.length === 1 && restored[0].id === "anthropic/claude-sonnet-5");
	check("offline strips stored metadata", restored[0].baseUrl === undefined);
}

// Successful detailed fetch: URL, auth, signal, mapping, persistence.
let successModels: any[] = [];
{
	const published: any[] = [];
	const ctx = makeContext({
		credential: { type: "api_key", key: "sk-stored" },
		publish: async (publication: any) => {
			published.push(publication);
			return true;
		},
	});
	const restoreFetch = stubFetch(() => jsonResponse(CATALOG));
	try {
		successModels = await config.refreshModels(ctx);
	} finally {
		restoreFetch();
	}

	const call = fetchCalls[0] ?? { url: "", init: undefined };
	check("fetches detailed catalog", call.url === `${BASE}/models?detailed=true&sort=favorites`);
	check("uses stored credential key", call.init?.headers?.Authorization === "Bearer sk-stored");
	check("forwards abort signal", call.init?.signal === ctx.signal);
	check("maps every record", successModels.length === 2);
	check("vision capability mapped", JSON.stringify(successModels[0].input) === '["text","image"]');
	check("reasoning capability mapped", successModels[0].reasoning === true);
	check("null max output defaulted", successModels[1].maxTokens === 8192);
	check("publish persisted snapshot", published.length === 1 && published[0].persist.models.length === 2);
	check("publish records checkedAt", typeof published[0].persist.checkedAt === "number");
	check(
		"persisted models carry store metadata",
		published[0].persist.models[0].provider === "nano-gpt" &&
			published[0].persist.models[0].api === "openai-completions" &&
			published[0].persist.models[0].baseUrl === BASE &&
			published[0].persist.models[0].type === "chat",
	);
	check("no stale metadata on returned models", successModels[0].provider === undefined && successModels[0].baseUrl === undefined);
}

// Failure paths never wipe the catalog.
{
	const restoreFetch = stubFetch(() => jsonResponse({ error: "rate_limited" }, 429));
	try {
		const models = await config.refreshModels(makeContext({ force: true, credential: { type: "api_key", key: "sk-stored" } }));
		check("non-OK keeps last known", models.length === 2 && models[0].id === "openai/gpt-5.6-sol");
	} finally {
		restoreFetch();
	}

	const restoreThrow = stubFetch(() => {
		throw new Error("network down");
	});
	try {
		const models = await config.refreshModels(makeContext({ force: true, credential: { type: "api_key", key: "sk-stored" } }));
		check("network error keeps last known", models.length === 2);
	} finally {
		restoreThrow();
	}

	const restoreMalformed = stubFetch(() => jsonResponse({ object: "list" }));
	try {
		const models = await config.refreshModels(makeContext({ force: true, credential: { type: "api_key", key: "sk-stored" } }));
		check("non-array payload keeps last known", models.length === 2);
	} finally {
		restoreMalformed();
	}

	const restoreEmpty = stubFetch(() => jsonResponse({ object: "list", data: [] }));
	try {
		const models = await config.refreshModels(makeContext({ force: true, credential: { type: "api_key", key: "sk-stored" } }));
		check("empty catalog keeps last known", models.length === 2);
	} finally {
		restoreEmpty();
	}
}

// Fresh snapshot is reused; force bypasses the TTL.
{
	const stored = { models: successModels, checkedAt: Date.now() };
	const restoreFetch = stubFetch(() => {
		throw new Error("should not fetch");
	});
	try {
		const models = await config.refreshModels(
			makeContext({ force: false, stored, credential: { type: "api_key", key: "sk-stored" } }),
		);
		check("fresh snapshot served without network", fetchCalls.length === 0 && models.length === 2);
	} finally {
		restoreFetch();
	}

	const restoreForced = stubFetch(() => jsonResponse(CATALOG));
	try {
		await config.refreshModels(makeContext({ force: true, stored, credential: { type: "api_key", key: "sk-stored" } }));
		check("force bypasses TTL", fetchCalls.length === 1);
	} finally {
		restoreForced();
	}
}

// Env fallback for the key and the sort override.
{
	const oldKey = process.env.NANOGPT_API_KEY;
	const oldSort = process.env.NANOGPT_MODEL_SORT;
	process.env.NANOGPT_API_KEY = "sk-env";
	process.env.NANOGPT_MODEL_SORT = "mostused";
	const restoreFetch = stubFetch(() => jsonResponse(CATALOG));
	try {
		await config.refreshModels(makeContext({ force: true }));
		check("env key used when no credential", fetchCalls[0]?.init?.headers?.Authorization === "Bearer sk-env");
		check("env sort override used in URL", fetchCalls[0]?.url.endsWith("detailed=true&sort=mostused"));
	} finally {
		restoreFetch();
		if (oldKey === undefined) delete process.env.NANOGPT_API_KEY;
		else process.env.NANOGPT_API_KEY = oldKey;
		if (oldSort === undefined) delete process.env.NANOGPT_MODEL_SORT;
		else process.env.NANOGPT_MODEL_SORT = oldSort;
	}

	delete process.env.NANOGPT_API_KEY;
	const restoreNoKey = stubFetch(() => jsonResponse(CATALOG));
	try {
		await config.refreshModels(makeContext({ force: true }));
		check("no key sends no auth header", fetchCalls[0]?.init?.headers?.Authorization === undefined);
	} finally {
		restoreNoKey();
	}
}

// --- 5. routing config + /nano-gpt command spine (#10) ----------------------
console.log("\n== routing config + /nano-gpt command spine ==");

type StubCommand = { name: string; options: Record<string, any> };

function createExtension() {
	const commands: StubCommand[] = [];
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const providers: Array<{ name: string; config: any }> = [];
	const pi = {
		registerProvider: (name: string, config: any) => {
			providers.push({ name, config });
		},
		registerCommand: (name: string, options: Record<string, any>) => {
			commands.push({ name, options });
		},
		on: (event: string, handler: (...args: any[]) => any) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
	nanoGptProvider(pi as any);
	return {
		commands,
		handlers,
		providers,
		command: (name: string) => commands.find((c) => c.name === name),
		handler: (event: string) => handlers.get(event)?.[0],
	};
}

function commandHandler(ext: ReturnType<typeof createExtension>, name = "nano-gpt") {
	const handler = ext.command(name)?.options?.handler;
	return typeof handler === "function" ? handler : async () => {};
}

function eventHandler(ext: ReturnType<typeof createExtension>, event: string) {
	const handler = ext.handler(event);
	return typeof handler === "function" ? handler : () => undefined;
}

function makeCommandContext(model: any, hasUI = true) {
	const notices: Array<{ message: string; type: string | undefined }> = [];
	const statuses: Array<[string, string | undefined]> = [];
	const ctx = {
		hasUI,
		model,
		ui: {
			notify: (message: string, type?: string) => {
				notices.push({ message, type });
			},
			setStatus: (key: string, text: string | undefined) => {
				statuses.push([key, text]);
			},
		},
	};
	return { ctx, notices, statuses };
}

async function withRoutingEnv<T>(
	values: Record<string, string | undefined>,
	fn: () => Promise<T> | T,
): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const key of Object.keys(values)) {
		saved[key] = process.env[key];
		if (values[key] === undefined) delete process.env[key];
		else process.env[key] = values[key];
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function readJsonIfAny(file: string): any {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

const routingTempRoot = mkdtempSync(path.join(os.tmpdir(), "nano-gpt-provider-routing-"));
process.on("exit", () => rmSync(routingTempRoot, { recursive: true, force: true }));
const routingFile = (name: string) => path.join(routingTempRoot, `${name}.json`);

// Registration surface and argument completions.
{
	const ext = createExtension();
	const cmd = ext.command("nano-gpt");
	check("provider nano-gpt still registered", ext.providers.some((p) => p.name === "nano-gpt"));
	check("registers /nano-gpt command", cmd?.name === "nano-gpt");
	check("command has description", typeof cmd?.options?.description === "string" && cmd.options.description.length > 0);
	check("command has handler", typeof cmd?.options?.handler === "function");
	const completions = (cmd?.options?.getArgumentCompletions ?? (() => null)) as (
		prefix: string,
	) => Promise<Array<{ value: string }> | null> | Array<{ value: string }> | null;
	const top = await completions("");
	check(
		"completions list top-level subcommands",
		Array.isArray(top) && ["use", "status", "clear"].every((s) => top.some((i) => i.value === s)),
		JSON.stringify(top),
	);
	const partial = await completions("cl");
	check(
		"completions filter partial subcommand",
		Array.isArray(partial) && partial.length === 1 && partial[0].value === "clear",
		JSON.stringify(partial),
	);
	const clearAll = await completions("clear ");
	check(
		"completions offer clear all",
		Array.isArray(clearAll) && clearAll.some((i) => i.value === "clear all"),
		JSON.stringify(clearAll),
	);
	const clearPartial = await completions("clear a");
	check(
		"completions filter clear target",
		Array.isArray(clearPartial) && clearPartial.length === 1 && clearPartial[0].value === "clear all",
		JSON.stringify(clearPartial),
	);
	const none = await completions("zzz");
	check("completions return null for unknown", none === null, JSON.stringify(none));
	check("registers before_provider_request handler", typeof ext.handler("before_provider_request") === "function");
	check("registers session_start handler", typeof ext.handler("session_start") === "function");
	check("registers model_select handler", typeof ext.handler("model_select") === "function");
	check("registers session_shutdown handler", typeof ext.handler("session_shutdown") === "function");
}

// /nano-gpt use <id>: offline, trimmed, persisted, PAYG notice, guards.
{
	const file = routingFile("use");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const { ctx, notices } = makeCommandContext({ provider: "nano-gpt", id: "model-a" });
			let fetchCalls = 0;
			const originalFetch = globalThis.fetch;
			globalThis.fetch = (async () => {
				fetchCalls++;
				throw new Error("network should not be called");
			}) as typeof fetch;
			try {
				await run("use  provider-alpha  ", ctx);
			} finally {
				globalThis.fetch = originalFetch;
			}
			const saved = readJsonIfAny(file);
			check("use trims and saves provider pin", saved?.models?.["model-a"]?.provider === "provider-alpha", JSON.stringify(saved));
			check("use makes no network call", fetchCalls === 0);
			check(
				"use notifies PAYG subscription reminder",
				notices.some((n) => /PAYG/i.test(n.message) && /subscription/i.test(n.message)),
				JSON.stringify(notices),
			);
			check(
				"use notifies provider-selection markup reminder",
				notices.some((n) => /5%/.test(n.message) && /markup/i.test(n.message)),
				JSON.stringify(notices),
			);
			check("use notice names pinned provider", notices.some((n) => n.message.includes("provider-alpha")), JSON.stringify(notices));
			check("atomic write leaves no temp sibling", !existsSync(`${file}.tmp`));

			notices.length = 0;
			await run("use", ctx);
			check("use without id warns", notices.some((n) => n.type === "warning"), JSON.stringify(notices));
			check("use without id leaves config unchanged", readJsonIfAny(file)?.models?.["model-a"]?.provider === "provider-alpha");

			const foreign = makeCommandContext({ provider: "openai", id: "gpt-5" });
			await run("use provider-beta", foreign.ctx);
			check(
				"use on non-nano-gpt model warns cleanly",
				foreign.notices.some((n) => n.type === "warning" && /nano-gpt/i.test(n.message)),
				JSON.stringify(foreign.notices),
			);
			check(
				"use on non-nano-gpt model writes nothing",
				readJsonIfAny(file)?.models?.["gpt-5"] === undefined &&
					readJsonIfAny(file)?.models?.["model-a"]?.provider === "provider-alpha",
			);

			const noModel = makeCommandContext(undefined);
			await run("use provider-gamma", noModel.ctx);
			check("use without active model warns cleanly", noModel.notices.some((n) => n.type === "warning"), JSON.stringify(noModel.notices));

			notices.length = 0;
			await run("bogus", ctx);
			check("unknown subcommand warns cleanly", notices.some((n) => n.type === "warning"), JSON.stringify(notices));
			check("unknown subcommand leaves config unchanged", readJsonIfAny(file)?.models?.["model-a"]?.provider === "provider-alpha");

			notices.length = 0;
			await run("   ", ctx);
			check(
				"empty args without select UI falls back to status report",
				notices.length === 1 && /nano-gpt routing for model-a/.test(notices[0].message),
				JSON.stringify(notices),
			);
		},
	);
}

// before_provider_request: guards, shallow copy, pin, isolation.
{
	const file = routingFile("payload");
	writeFileSync(
		file,
		JSON.stringify({ models: { "model-a": { provider: "provider-alpha" }, "model-b": { provider: "provider-beta" } } }),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: "price", NANOGPT_PROVIDER_CACHING: "sticky" },
		async () => {
			const ext = createExtension();
			const before = eventHandler(ext, "before_provider_request") as (event: any, ctx: any) => any;
			const payload = { model: "model-a", messages: [{ role: "user", content: "hi" }], temperature: 0.2 };
			const result = await before(
				{ type: "before_provider_request", payload },
				{ model: { provider: "nano-gpt", id: "model-a" } },
			);
			check("pinned request emits provider.only", JSON.stringify(result?.provider) === '{"only":["provider-alpha"]}', JSON.stringify(result));
			check(
				"pinned request preserves payload fields",
				result?.model === "model-a" && result?.temperature === 0.2 && result?.messages === payload.messages,
			);
			check("pinned request returns shallow copy", result !== payload && !("provider" in payload));
			check(
				"pinned request suppresses sort/caching wire fields",
				result?.caching === undefined && result?.stickyProvider === undefined && result?.provider?.sort === undefined,
				JSON.stringify(result),
			);

			const envOnly = await before(
				{ type: "before_provider_request", payload: { model: "model-c", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-c" } },
			);
			check(
				"unpinned model receives env sort+caching",
				JSON.stringify(envOnly?.provider) === '{"sort":"price"}' &&
					envOnly?.caching === true &&
					envOnly?.stickyProvider === true,
				JSON.stringify(envOnly),
			);
			await withRoutingEnv(
				{ NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
				async () => {
					const plain = await before(
						{ type: "before_provider_request", payload: { model: "model-c", messages: [] } },
						{ model: { provider: "nano-gpt", id: "model-c" } },
					);
					check("unpinned model omits all routing fields when unset", plain === undefined, JSON.stringify(plain));
				},
			);

			const resultB = await before(
				{ type: "before_provider_request", payload: { model: "model-b", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-b" } },
			);
			check("provider pins are isolated per model", JSON.stringify(resultB?.provider) === '{"only":["provider-beta"]}', JSON.stringify(resultB));

			const mismatch = await before(
				{ type: "before_provider_request", payload: { model: "model-b", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-a" } },
			);
			check("mismatched payload.model left untouched", mismatch === undefined, JSON.stringify(mismatch));

			const numericModel = await before(
				{ type: "before_provider_request", payload: { model: 42 } },
				{ model: { provider: "nano-gpt", id: "model-a" } },
			);
			check("non-string payload.model left untouched", numericModel === undefined, JSON.stringify(numericModel));

			const nullPayload = await before(
				{ type: "before_provider_request", payload: null },
				{ model: { provider: "nano-gpt", id: "model-a" } },
			);
			const primitivePayload = await before(
				{ type: "before_provider_request", payload: "model-a" },
				{ model: { provider: "nano-gpt", id: "model-a" } },
			);
			check("null/primitive payload left untouched", nullPayload === undefined && primitivePayload === undefined);

			const foreign = await before(
				{ type: "before_provider_request", payload: { model: "model-a", messages: [] } },
				{ model: { provider: "openai", id: "model-a" } },
			);
			check("non-nano-gpt provider request untouched", foreign === undefined, JSON.stringify(foreign));

			const noModel = await before(
				{ type: "before_provider_request", payload: { model: "model-a", messages: [] } },
				{ model: undefined },
			);
			check("missing active model left untouched", noModel === undefined, JSON.stringify(noModel));
		},
	);
}

// /nano-gpt status: effective routing, defaults, and sources.
{
	const file = routingFile("status");
	writeFileSync(
		file,
		JSON.stringify({
			sort: "price",
			caching: "on",
			models: { "model-a": { provider: "provider-alpha", sort: "latency" } },
		}),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: "throughput", NANOGPT_PROVIDER_CACHING: "sticky" },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const active = makeCommandContext({ provider: "nano-gpt", id: "model-a" });
			await run("status", active.ctx);
			const status = active.notices[0]?.message ?? "";
			check("status reports active model id", status.includes("model-a"), status);
			check(
				"status reports effective pin and persisted source",
				status.includes("provider-alpha") && /pin/i.test(status) && /persisted/i.test(status),
				status,
			);
			check("status reports per-model sort override", status.includes("latency") && /per-model/i.test(status), status);
			check("status reports global defaults section", /global defaults/i.test(status), status);
			check(
				"status reports persisted global sort",
				status.includes("price") && /CACHING|caching/.test(status) && /on\b/.test(status),
				status,
			);

			const other = makeCommandContext({ provider: "nano-gpt", id: "model-other" });
			await run("status", other.ctx);
			const otherStatus = other.notices[0]?.message ?? "";
			check(
				"config globals beat env defaults",
				otherStatus.includes("price") &&
					otherStatus.includes("on") &&
					!otherStatus.includes("throughput") &&
					!otherStatus.includes("sticky"),
				otherStatus,
			);

			const foreign = makeCommandContext({ provider: "openai", id: "gpt-5" });
			await run("status", foreign.ctx);
			const foreignStatus = foreign.notices[0]?.message ?? "";
			check(
				"status on non-nano-gpt model reports cleanly",
				/not a nano-gpt/i.test(foreignStatus) && /global defaults/i.test(foreignStatus),
				foreignStatus,
			);

			const noModel = makeCommandContext(undefined);
			await run("status", noModel.ctx);
			check(
				"status without active model reports cleanly",
				/no active model/i.test(noModel.notices[0]?.message ?? ""),
				JSON.stringify(noModel.notices),
			);

			const envFile = routingFile("status-env-empty");
			await withRoutingEnv({ NANOGPT_PROVIDER_CONFIG: envFile }, async () => {
				const envExt = createExtension();
				const envRun = commandHandler(envExt);
				const envCtx = makeCommandContext({ provider: "nano-gpt", id: "model-env" });
				await envRun("status", envCtx.ctx);
				const envStatus = envCtx.notices[0]?.message ?? "";
				check(
					"env defaults reported with env source",
					envStatus.includes("throughput") && envStatus.includes("sticky") && /env default/i.test(envStatus),
					envStatus,
				);
			});
		},
	);
}

// Env aliases and normalization.
{
	await withRoutingEnv(
		{
			NANOGPT_PROVIDER_CONFIG: routingFile("env-aliases"),
			NANOGPT_PROVIDER_SORT: " Auto ",
			NANOGPT_PROVIDER_CACHING: "true",
		},
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const ctx = makeCommandContext({ provider: "nano-gpt", id: "model-env-alias" });
			await run("status", ctx.ctx);
			const text = ctx.notices[0]?.message ?? "";
			check("env sort normalized case/space", text.includes("auto") && /env default/i.test(text), text);
			check("env caching true alias -> on", /on \(env default/i.test(text), text);
		},
	);
	await withRoutingEnv(
		{
			NANOGPT_PROVIDER_CONFIG: routingFile("env-aliases-false"),
			NANOGPT_PROVIDER_SORT: "none",
			NANOGPT_PROVIDER_CACHING: "false",
		},
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const ctx = makeCommandContext({ provider: "nano-gpt", id: "model-env-alias" });
			await run("status", ctx.ctx);
			const text = ctx.notices[0]?.message ?? "";
			check("env sort none preserved verbatim", text.includes("none") && /env default/i.test(text), text);
			check("env caching false alias -> off", /off \(env default/i.test(text), text);
		},
	);
}

// /nano-gpt clear and clear all.
{
	const file = routingFile("clear");
	writeFileSync(
		file,
		JSON.stringify({
			sort: "speed",
			caching: "on",
			models: {
				"model-a": { provider: "provider-alpha" },
				"model-b": { provider: "provider-beta", sort: "price" },
			},
		}),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const a = makeCommandContext({ provider: "nano-gpt", id: "model-a" });
			await run("clear", a.ctx);
			const afterA = readJsonIfAny(file);
			check("clear removes active model overrides", afterA?.models?.["model-a"] === undefined, JSON.stringify(afterA));
			check(
				"clear keeps other models and global defaults",
				afterA?.models?.["model-b"]?.provider === "provider-beta" && afterA?.sort === "speed" && afterA?.caching === "on",
				JSON.stringify(afterA),
			);
			check("clear notifies user", a.notices.some((n) => /clear/i.test(n.message)), JSON.stringify(a.notices));

			const b = makeCommandContext({ provider: "nano-gpt", id: "model-b" });
			await run("clear", b.ctx);
			const afterB = readJsonIfAny(file);
			check("clear prunes empty models map", afterB?.models === undefined, JSON.stringify(afterB));
			check("clear preserves global defaults", afterB?.sort === "speed" && afterB?.caching === "on", JSON.stringify(afterB));

			const foreign = makeCommandContext({ provider: "openai", id: "model-a" });
			await run("clear", foreign.ctx);
			check("clear on non-nano-gpt model warns cleanly", foreign.notices.some((n) => n.type === "warning"), JSON.stringify(foreign.notices));
			check("clear on non-nano-gpt model does not write", readJsonIfAny(file)?.sort === "speed");

			a.notices.length = 0;
			await run("clear sometimes", a.ctx);
			check("invalid clear target warns cleanly", a.notices.some((n) => n.type === "warning"), JSON.stringify(a.notices));
			check("invalid clear target leaves config intact", readJsonIfAny(file)?.sort === "speed");

			const reset = makeCommandContext({ provider: "openai", id: "gpt-5" });
			await run("clear all", reset.ctx);
			check("clear all resets persisted config to empty", JSON.stringify(readJsonIfAny(file)) === "{}", JSON.stringify(readJsonIfAny(file)));
			check("clear all notifies user", reset.notices.some((n) => /cleared all/i.test(n.message)), JSON.stringify(reset.notices));
		},
	);
}

// Persistence across fresh factory registration and session_start reload.
{
	const file = routingFile("reload");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext1 = createExtension();
			const run = commandHandler(ext1);
			const ctx = makeCommandContext({ provider: "nano-gpt", id: "model-reload" });
			await run("use provider-persisted", ctx.ctx);

			const ext2 = createExtension();
			const before2 = eventHandler(ext2, "before_provider_request") as any;
			const persisted = await before2(
				{ type: "before_provider_request", payload: { model: "model-reload", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-reload" } },
			);
			check("fresh factory reads persisted pin", JSON.stringify(persisted?.provider) === '{"only":["provider-persisted"]}', JSON.stringify(persisted));

			const ext3 = createExtension();
			const before3 = eventHandler(ext3, "before_provider_request") as any;
			const beforeStart = await before3(
				{ type: "before_provider_request", payload: { model: "model-reload", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-reload" } },
			);
			check("factory initial load sees old pin", JSON.stringify(beforeStart?.provider) === '{"only":["provider-persisted"]}', JSON.stringify(beforeStart));

			writeFileSync(file, JSON.stringify({ models: { "model-reload": { provider: "provider-external" } } }), "utf8");
			const start = eventHandler(ext3, "session_start") as any;
			await start({ type: "session_start" }, makeCommandContext({ provider: "nano-gpt", id: "model-reload" }).ctx);
			const afterStart = await before3(
				{ type: "before_provider_request", payload: { model: "model-reload", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-reload" } },
			);
			check("session_start reloads persisted config", JSON.stringify(afterStart?.provider) === '{"only":["provider-external"]}', JSON.stringify(afterStart));
		},
	);
}

// Corrupt, invalid, and unwritable configs are absorbed.
{
	const corrupt = routingFile("corrupt");
	writeFileSync(corrupt, "{ definitely not json", "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: corrupt, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const before = eventHandler(ext, "before_provider_request") as any;
			const result = await before(
				{ type: "before_provider_request", payload: { model: "model-corrupt", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-corrupt" } },
			);
			check("corrupt config loads neutral without throwing", result === undefined, JSON.stringify(result));
			const run = commandHandler(ext);
			const statusCtx = makeCommandContext({ provider: "nano-gpt", id: "model-corrupt" });
			await run("status", statusCtx.ctx);
			check(
				"status works with corrupt config absorbed",
				statusCtx.notices.length === 1 && /unset/i.test(statusCtx.notices[0].message),
				JSON.stringify(statusCtx.notices),
			);
			const useCtx = makeCommandContext({ provider: "nano-gpt", id: "model-corrupt" });
			await run("use provider-recovered", useCtx.ctx);
			check(
				"use rewrites corrupt config with valid JSON",
				readJsonIfAny(corrupt)?.models?.["model-corrupt"]?.provider === "provider-recovered",
				JSON.stringify(readJsonIfAny(corrupt)),
			);
		},
	);

	const sanitizeFile = routingFile("sanitize");
	writeFileSync(
		sanitizeFile,
		JSON.stringify({
			sort: "  PRICE ",
			caching: "nonsense",
			unknown: true,
			models: {
				"model-a": { provider: "  provider-alpha  ", sort: "bogus", caching: "bad", extra: 1 },
				"model-b": { provider: "   " },
				"": { provider: "provider-empty-key" },
				"model-c": "not-an-object",
				"model-d": { provider: "provider-d", caching: "sticky", sort: "auto" },
			},
		}),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: sanitizeFile, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const before = eventHandler(ext, "before_provider_request") as any;
			const a = await before(
				{ type: "before_provider_request", payload: { model: "model-a", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-a" } },
			);
			check("load trims valid pin and ignores invalid fields", JSON.stringify(a?.provider) === '{"only":["provider-alpha"]}', JSON.stringify(a));
			const b = await before(
				{ type: "before_provider_request", payload: { model: "model-b", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-b" } },
			);
			check(
				"empty provider entry pruned (no pin, global sort only)",
				b?.provider?.only === undefined && JSON.stringify(b?.provider) === '{"sort":"price"}',
				JSON.stringify(b),
			);
			const d = await before(
				{ type: "before_provider_request", payload: { model: "model-d", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-d" } },
			);
			check("valid mixed entry pin still emitted", JSON.stringify(d?.provider) === '{"only":["provider-d"]}', JSON.stringify(d));
			const run = commandHandler(ext);
			const statusCtx = makeCommandContext({ provider: "nano-gpt", id: "model-a" });
			await run("status", statusCtx.ctx);
			const text = statusCtx.notices[0]?.message ?? "";
			check("sanitized global sort accepted case-insensitively", text.includes("price") && /persisted/.test(text), text);
			check("invalid global caching ignored", !text.includes("nonsense"), text);
		},
	);

	const blocker = routingFile("blocker");
	writeFileSync(blocker, "not a directory", "utf8");
	const unreadable = path.join(blocker, "nested", "config.json");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: unreadable, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const before = eventHandler(ext, "before_provider_request") as any;
			const initial = await before(
				{ type: "before_provider_request", payload: { model: "model-unwritable", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-unwritable" } },
			);
			check("unreadable config loads neutral", initial === undefined, JSON.stringify(initial));
			const useCtx = makeCommandContext({ provider: "nano-gpt", id: "model-unwritable" });
			await run("use provider-nope", useCtx.ctx);
			check(
				"unwritable config use absorbs error and warns",
				useCtx.notices.some((n) => /could not save|unwritable/i.test(n.message)),
				JSON.stringify(useCtx.notices),
			);
			const afterFail = await before(
				{ type: "before_provider_request", payload: { model: "model-unwritable", messages: [] } },
				{ model: { provider: "nano-gpt", id: "model-unwritable" } },
			);
			check("failed persist does not apply in-memory pin", afterFail === undefined, JSON.stringify(afterFail));
			const resetCtx = makeCommandContext({ provider: "nano-gpt", id: "model-unwritable" });
			await run("clear all", resetCtx.ctx);
			check(
				"clear all on unwritable config absorbs error and warns",
				resetCtx.notices.some((n) => /could not save|unwritable/i.test(n.message)),
				JSON.stringify(resetCtx.notices),
			);
		},
	);
}

// --- 6. provider.sort and prompt-cache routing (#11) -------------------------
console.log("\n== provider.sort and prompt-cache routing ==");

const ALL_SORT_VALUES = ["speed", "throughput", "latency", "price", "auto", "none", "default"] as const;

function makeExtension(file: string) {
	writeFileSync(file, JSON.stringify({}), "utf8");
	return createExtension();
}

async function wireFor(ext: ReturnType<typeof createExtension>, modelId: string) {
	const before = eventHandler(ext, "before_provider_request") as (event: any, ctx: any) => any;
	return await before(
		{ type: "before_provider_request", payload: { model: modelId, messages: [] } },
		{ model: { provider: "nano-gpt", id: modelId } },
	);
}

// All seven sort values round-trip verbatim on the wire; unset omits `provider`.
{
	const file = routingFile("sort-values");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const ctx = makeCommandContext({ provider: "nano-gpt", id: "model-sort" });
			for (const sort of ALL_SORT_VALUES) {
				await run(`sort ${sort}`, ctx.ctx);
				const result = await wireFor(ext, "model-sort");
				check(
					`sort ${sort} emitted verbatim on wire`,
					JSON.stringify(result?.provider) === JSON.stringify({ sort }) &&
						result?.caching === undefined &&
						result?.stickyProvider === undefined,
					JSON.stringify(result),
				);
			}
			await run("sort clear", ctx.ctx);
			const cleared = await wireFor(ext, "model-sort");
			check("sort clear omits provider field entirely", cleared === undefined, JSON.stringify(cleared));
			check("sort clear removes persisted global sort", readJsonIfAny(file)?.sort === undefined, JSON.stringify(readJsonIfAny(file)));
		},
	);
}

// /nano-gpt sort: global + per-model, notices, precedence, invalids.
{
	const file = routingFile("sort-commands");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = makeExtension(file);
			const run = commandHandler(ext);
			const active = makeCommandContext({ provider: "nano-gpt", id: "model-s" });

			await run("sort price", active.ctx);
			check("global sort persisted", readJsonIfAny(file)?.sort === "price", JSON.stringify(readJsonIfAny(file)));
			check(
				"ranking sort warns about PAYG subscription bypass",
				active.notices.some((n) => n.type === "warning" && /PAYG/i.test(n.message) && /subscription/i.test(n.message)),
				JSON.stringify(active.notices),
			);
			check(
				"ranking sort warns about provider-selection markup",
				active.notices.some((n) => /5%/.test(n.message) && /markup/i.test(n.message)),
				JSON.stringify(active.notices),
			);

			await run("sort --model latency", active.ctx);
			check(
				"per-model sort persisted without touching global",
				readJsonIfAny(file)?.models?.["model-s"]?.sort === "latency" && readJsonIfAny(file)?.sort === "price",
				JSON.stringify(readJsonIfAny(file)),
			);
			const perModelWire = await wireFor(ext, "model-s");
			check(
				"per-model sort beats global persisted sort",
				JSON.stringify(perModelWire?.provider) === '{"sort":"latency"}',
				JSON.stringify(perModelWire),
			);
			const otherWire = await wireFor(ext, "model-other");
			check(
				"other models keep the global persisted sort",
				JSON.stringify(otherWire?.provider) === '{"sort":"price"}',
				JSON.stringify(otherWire),
			);

			active.notices.length = 0;
			await run("sort auto", active.ctx);
			check("auto sort does not warn PAYG", !active.notices.some((n) => /PAYG/i.test(n.message)), JSON.stringify(active.notices));
			await run("sort --model clear", active.ctx);
			check(
				"per-model sort clear reverts to global sort",
				readJsonIfAny(file)?.models?.["model-s"] === undefined && readJsonIfAny(file)?.sort === "auto",
				JSON.stringify(readJsonIfAny(file)),
			);
			const revertedWire = await wireFor(ext, "model-s");
			check(
				"cleared per-model sort falls back to global on wire",
				JSON.stringify(revertedWire?.provider) === '{"sort":"auto"}',
				JSON.stringify(revertedWire),
			);

			active.notices.length = 0;
			await run("sort bogus", active.ctx);
			check("invalid sort warns cleanly", active.notices.some((n) => n.type === "warning"), JSON.stringify(active.notices));
			check("invalid sort does not write", readJsonIfAny(file)?.sort === "auto", JSON.stringify(readJsonIfAny(file)));

			const foreign = makeCommandContext({ provider: "openai", id: "gpt-5" });
			await run("sort --model price", foreign.ctx);
			check(
				"per-model sort on non-nano-gpt model warns cleanly",
				foreign.notices.some((n) => n.type === "warning"),
				JSON.stringify(foreign.notices),
			);
			check("per-model sort on non-nano-gpt model writes nothing", readJsonIfAny(file)?.models === undefined, JSON.stringify(readJsonIfAny(file)));

			active.notices.length = 0;
			await run("sort", active.ctx);
			check("bare sort reports current routing", /sort:/i.test(active.notices[0]?.message ?? ""), JSON.stringify(active.notices));

			// Clearing the persisted global sort reverts to the env default, then unset.
			await withRoutingEnv({ NANOGPT_PROVIDER_SORT: "throughput" }, async () => {
				active.notices.length = 0;
				await run("sort clear", active.ctx);
				check(
					"global sort clear reverts to env default",
					readJsonIfAny(file)?.sort === undefined && active.notices.some((n) => /env default/i.test(n.message)),
					JSON.stringify(active.notices),
				);
				const envWire = await wireFor(ext, "model-s");
				check(
					"env default sort applies on wire after clear",
					JSON.stringify(envWire?.provider) === '{"sort":"throughput"}',
					JSON.stringify(envWire),
				);
			});
			const unsetWire = await wireFor(ext, "model-s");
			check("sort omitted after clear with no env default", unsetWire === undefined, JSON.stringify(unsetWire));
		},
	);
}

// /nano-gpt caching: per-model/global modes, aliases, precedence, warnings.
{
	const file = routingFile("caching-commands");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = makeExtension(file);
			const run = commandHandler(ext);
			const active = makeCommandContext({ provider: "nano-gpt", id: "model-c" });

			await run("caching on", active.ctx);
			check("per-model caching on persisted", readJsonIfAny(file)?.models?.["model-c"]?.caching === "on", JSON.stringify(readJsonIfAny(file)));
			const onWire = await wireFor(ext, "model-c");
			check(
				"caching on sends top-level caching true only",
				onWire?.caching === true && onWire?.stickyProvider === undefined && onWire?.provider === undefined,
				JSON.stringify(onWire),
			);

			await run("caching sticky", active.ctx);
			const stickyWire = await wireFor(ext, "model-c");
			check(
				"caching sticky sends caching and stickyProvider",
				stickyWire?.caching === true && stickyWire?.stickyProvider === true,
				JSON.stringify(stickyWire),
			);

			await run("caching off", active.ctx);
			const offWire = await wireFor(ext, "model-c");
			check(
				"caching off omits caching and stickyProvider",
				offWire?.caching === undefined && offWire?.stickyProvider === undefined,
				JSON.stringify(offWire),
			);

			// Global caching, including the cache-capable-provider warning.
			active.notices.length = 0;
			await run("caching --global on", active.ctx);
			check("global caching persisted", readJsonIfAny(file)?.caching === "on", JSON.stringify(readJsonIfAny(file)));
			check(
				"enabling global caching warns about cache-capable providers",
				active.notices.some((n) => n.type === "warning" && /cache-capable/i.test(n.message) && /caching: true/i.test(n.message)),
				JSON.stringify(active.notices),
			);
			const otherWire = await wireFor(ext, "model-other");
			check("global caching applies to unconfigured models", otherWire?.caching === true, JSON.stringify(otherWire));
			const modelOffWire = await wireFor(ext, "model-c");
			check(
				"per-model caching off beats global caching on",
				modelOffWire?.caching === undefined && modelOffWire?.stickyProvider === undefined,
				JSON.stringify(modelOffWire),
			);

			await run("caching --global sticky", active.ctx);
			const globalStickyWire = await wireFor(ext, "model-other");
			check(
				"global sticky caching emits both fields",
				globalStickyWire?.caching === true && globalStickyWire?.stickyProvider === true,
				JSON.stringify(globalStickyWire),
			);

			active.notices.length = 0;
			await run("caching --global clear", active.ctx);
			check("global caching clear removes persisted value", readJsonIfAny(file)?.caching === undefined, JSON.stringify(readJsonIfAny(file)));
			check("global caching clear notifies", /clear/i.test(active.notices[0]?.message ?? ""), JSON.stringify(active.notices));
			const clearedWire = await wireFor(ext, "model-other");
			check("cleared global caching omits caching on wire", clearedWire === undefined, JSON.stringify(clearedWire));

			active.notices.length = 0;
			await run("caching bogus", active.ctx);
			check("invalid caching mode warns cleanly", active.notices.some((n) => n.type === "warning"), JSON.stringify(active.notices));
			check("invalid caching mode does not write", readJsonIfAny(file)?.caching === undefined, JSON.stringify(readJsonIfAny(file)));

			active.notices.length = 0;
			await run("caching clear", active.ctx);
			check(
				"per-model caching clear removes only the caching override",
				readJsonIfAny(file)?.models?.["model-c"] === undefined && readJsonIfAny(file)?.sort === undefined,
				JSON.stringify(readJsonIfAny(file)),
			);

			const foreign = makeCommandContext({ provider: "openai", id: "gpt-5" });
			await run("caching on", foreign.ctx);
			check(
				"per-model caching on non-nano-gpt model warns cleanly",
				foreign.notices.some((n) => n.type === "warning"),
				JSON.stringify(foreign.notices),
			);
			check(
				"per-model caching on non-nano-gpt model writes nothing",
				readJsonIfAny(file)?.models === undefined,
				JSON.stringify(readJsonIfAny(file)),
			);

			active.notices.length = 0;
			await run("caching", active.ctx);
			check("bare caching reports current routing", /caching:/i.test(active.notices[0]?.message ?? ""), JSON.stringify(active.notices));

			// Env defaults + aliases apply when no persisted caching exists.
			await withRoutingEnv({ NANOGPT_PROVIDER_CACHING: "true" }, async () => {
				const envWire = await wireFor(ext, "model-c");
				check(
					"env caching true alias sends caching true",
					envWire?.caching === true && envWire?.stickyProvider === undefined,
					JSON.stringify(envWire),
				);
			});
			await withRoutingEnv({ NANOGPT_PROVIDER_CACHING: "false" }, async () => {
				const envWire = await wireFor(ext, "model-c");
				check("env caching false alias omits caching", envWire === undefined, JSON.stringify(envWire));
			});
			await withRoutingEnv({ NANOGPT_PROVIDER_CACHING: " Sticky " }, async () => {
				const envWire = await wireFor(ext, "model-c");
				check(
					"env caching sticky alias normalized",
					envWire?.caching === true && envWire?.stickyProvider === true,
					JSON.stringify(envWire),
				);
			});
		},
	);
}

// Pin suppresses sort/caching; unpinned sort + caching compose on the wire.
{
	const file = routingFile("compose");
	writeFileSync(
		file,
		JSON.stringify({
			sort: "speed",
			caching: "on",
			models: {
				"model-pinned": { provider: "provider-pin", sort: "price", caching: "sticky" },
				"model-composed": { sort: "latency", caching: "sticky" },
			},
		}),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: "throughput", NANOGPT_PROVIDER_CACHING: "sticky" },
		async () => {
		const ext = createExtension();
		const pinned = await wireFor(ext, "model-pinned");
		check(
			"pin suppresses per-model and global sort/caching",
			JSON.stringify(pinned?.provider) === '{"only":["provider-pin"]}' &&
				pinned?.caching === undefined &&
				pinned?.stickyProvider === undefined,
			JSON.stringify(pinned),
		);
		const composed = await wireFor(ext, "model-composed");
		check(
			"per-model sort composes with per-model sticky caching",
			JSON.stringify(composed?.provider) === '{"sort":"latency"}' &&
				composed?.caching === true &&
				composed?.stickyProvider === true,
			JSON.stringify(composed),
		);
		const globalWire = await wireFor(ext, "model-plain");
		check(
			"global sort and caching compose on wire",
			JSON.stringify(globalWire?.provider) === '{"sort":"speed"}' &&
				globalWire?.caching === true &&
				globalWire?.stickyProvider === undefined,
			JSON.stringify(globalWire),
		);
		const run = commandHandler(ext);
		const status = makeCommandContext({ provider: "nano-gpt", id: "model-composed" });
		await run("status", status.ctx);
		const text = status.notices[0]?.message ?? "";
		check("status reports per-model override origin", /per-model override/i.test(text), text);
		check("status reports global persisted origin", /global persisted/i.test(text), text);
	},
	);
}

// /nano-gpt clear removes pin + per-model sort + per-model caching together.
{
	const file = routingFile("clear-full");
	writeFileSync(
		file,
		JSON.stringify({
			sort: "speed",
			caching: "on",
			models: {
				"model-full": { provider: "provider-x", sort: "auto", caching: "sticky" },
				"model-keep": { provider: "provider-y" },
			},
		}),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
		const ext = createExtension();
		const run = commandHandler(ext);
		const active = makeCommandContext({ provider: "nano-gpt", id: "model-full" });
		await run("clear", active.ctx);
		const saved = readJsonIfAny(file);
		check("clear removes pin+sort+caching for active model", saved?.models?.["model-full"] === undefined, JSON.stringify(saved));
		check(
			"clear keeps other models and global defaults",
			saved?.models?.["model-keep"]?.provider === "provider-y" && saved?.sort === "speed" && saved?.caching === "on",
			JSON.stringify(saved),
		);
		const wire = await wireFor(ext, "model-full");
		check(
			"cleared model falls back to global routing",
			JSON.stringify(wire?.provider) === '{"sort":"speed"}' && wire?.caching === true,
			JSON.stringify(wire),
		);
	},
	);
}

// Completions for sort/caching subcommands, values, and flags.
{
	const ext = createExtension();
	const completions = (ext.command("nano-gpt")?.options?.getArgumentCompletions ?? (() => null)) as (
		prefix: string,
	) => Promise<Array<{ value: string }> | null> | Array<{ value: string }> | null;
	const values = async (prefix: string) => {
		const list = await completions(prefix);
		return Array.isArray(list) ? list.map((item) => item.value) : null;
	};
	const top = await values("");
	check(
		"completions include sort and caching subcommands",
		top !== null && ["use", "sort", "caching", "status", "clear"].every((s) => top.includes(s)),
		JSON.stringify(top),
	);
	const sortPartial = await values("so");
	check(
		"completions prefix-filter sort",
		sortPartial !== null && sortPartial.length === 1 && sortPartial[0] === "sort",
		JSON.stringify(sortPartial),
	);
	const cachingPartial = await values("ca");
	check(
		"completions prefix-filter caching",
		cachingPartial !== null && cachingPartial.length === 1 && cachingPartial[0] === "caching",
		JSON.stringify(cachingPartial),
	);
	const sortValues = await values("sort ");
	check(
		"completions offer all seven sort values, clear, and --model",
		sortValues !== null &&
			ALL_SORT_VALUES.every((v) => sortValues.includes(`sort ${v}`)) &&
			sortValues.includes("sort clear") &&
			sortValues.includes("sort --model"),
		JSON.stringify(sortValues),
	);
	const sortFiltered = await values("sort p");
	check(
		"completions filter sort values",
		sortFiltered !== null && sortFiltered.length === 1 && sortFiltered[0] === "sort price",
		JSON.stringify(sortFiltered),
	);
	const sortFlag = await values("sort --m");
	check(
		"completions offer --model flag",
		sortFlag !== null && sortFlag.length === 1 && sortFlag[0] === "sort --model",
		JSON.stringify(sortFlag),
	);
	const sortModelValues = await values("sort --model ");
	check(
		"completions offer per-model sort values and clear",
		sortModelValues !== null &&
			ALL_SORT_VALUES.every((v) => sortModelValues.includes(`sort --model ${v}`)) &&
			sortModelValues.includes("sort --model clear"),
		JSON.stringify(sortModelValues),
	);
	const cachingValues = await values("caching ");
	check(
		"completions offer caching modes, clear, and --global",
		cachingValues !== null &&
			["off", "on", "sticky"].every((m) => cachingValues.includes(`caching ${m}`)) &&
			cachingValues.includes("caching clear") &&
			cachingValues.includes("caching --global"),
		JSON.stringify(cachingValues),
	);
	const cachingFlag = await values("caching --g");
	check(
		"completions offer --global flag",
		cachingFlag !== null && cachingFlag.length === 1 && cachingFlag[0] === "caching --global",
		JSON.stringify(cachingFlag),
	);
	const cachingGlobalValues = await values("caching --global ");
	check(
		"completions offer global caching modes and clear",
		cachingGlobalValues !== null &&
			["off", "on", "sticky", "clear"].every((m) => cachingGlobalValues.includes(`caching --global ${m}`)),
		JSON.stringify(cachingGlobalValues),
	);
	check("completions return null for use arguments", (await values("use ")) === null);
	check("completions return null for unknown subcommand args", (await values("sort --model speed extra")) === null);
}

// --- 7. zero-token footer badge (#12) --------------------------------------
console.log("\n== zero-token footer badge ==");

const BADGE_KEY = "nano-gpt";

function makeBadgeContext(
	model: any,
	options: { hasUI?: boolean; ui?: boolean; throwOnSetStatus?: boolean } = {},
) {
	const statuses: Array<[string, string | undefined]> = [];
	const notices: Array<{ message: string; type: string | undefined }> = [];
	const hasUI = options.hasUI ?? true;
	const ui =
		options.ui === false
			? undefined
			: {
					notify: (message: string, type?: string) => {
						notices.push({ message, type });
					},
					setStatus: (key: string, text: string | undefined) => {
						if (options.throwOnSetStatus) throw new Error("status boom");
						statuses.push([key, text]);
					},
					select: async () => undefined,
				};
	return { ctx: { hasUI, model, ui } as any, statuses, notices };
}

function lastBadge(statuses: Array<[string, string | undefined]>): string | undefined {
	for (let i = statuses.length - 1; i >= 0; i--) {
		if (statuses[i][0] === BADGE_KEY) return statuses[i][1];
	}
	return undefined;
}

// Every badge state renders compactly on model_select, using one status key.
{
	const file = routingFile("badge-states");
	writeFileSync(
		file,
		JSON.stringify({
			models: {
				"m-pin": { provider: "provider-x", sort: "price", caching: "sticky" },
				"m-sort-speed": { sort: "speed" },
				"m-sort-throughput": { sort: "throughput" },
				"m-sort-latency": { sort: "latency" },
				"m-sort-price": { sort: "price" },
				"m-sort-auto": { sort: "auto" },
				"m-sort-none": { sort: "none" },
				"m-sort-default": { sort: "default" },
				"m-cache-on": { caching: "on" },
				"m-cache-sticky": { caching: "sticky" },
				"m-cache-off": { caching: "off" },
				"m-combined": { sort: "price", caching: "on" },
				"m-combined-sticky": { sort: "latency", caching: "sticky" },
				"m-default": {},
			},
		}),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const select = eventHandler(ext, "model_select") as (event: any, ctx: any) => any;
			const cases: Array<[string, string, string | undefined]> = [
				["m-pin", "pin renders provider id (pin wins over sort/caching)", "nano-gpt: provider-x"],
				["m-sort-speed", "sort speed", "nano-gpt: sort=speed"],
				["m-sort-throughput", "sort throughput", "nano-gpt: sort=throughput"],
				["m-sort-latency", "sort latency", "nano-gpt: sort=latency"],
				["m-sort-price", "sort price", "nano-gpt: sort=price"],
				["m-sort-auto", "sort auto", "nano-gpt: sort=auto"],
				["m-sort-none", "sort none", "nano-gpt: sort=none"],
				["m-sort-default", "sort default", "nano-gpt: sort=default"],
				["m-cache-on", "caching on", "nano-gpt: caching"],
				["m-cache-sticky", "caching sticky", "nano-gpt: sticky-cache"],
				["m-cache-off", "caching off is default (hidden)", undefined],
				["m-combined", "sort + caching combined", "nano-gpt: sort=price+cache"],
				["m-combined-sticky", "sort + sticky caching combined", "nano-gpt: sort=latency+sticky-cache"],
				["m-default", "default/unset routing hidden", undefined],
			];
			for (const [id, label, expected] of cases) {
				const { ctx, statuses } = makeBadgeContext({ provider: "nano-gpt", id });
				await select({ type: "model_select", model: ctx.model }, ctx);
				check(
					`badge ${label}`,
					statuses.length > 0 && lastBadge(statuses) === expected,
					JSON.stringify(statuses),
				);
			}
			// All updates use the single status key.
			let otherKeys = 0;
			const ctx = makeBadgeContext({ provider: "nano-gpt", id: "m-pin" });
			await select({ type: "model_select", model: ctx.ctx.model }, ctx.ctx);
			for (const [key] of ctx.statuses) if (key !== BADGE_KEY) otherKeys++;
			check("badge updates use one status key", otherKeys === 0 && ctx.statuses.length > 0, JSON.stringify(ctx.statuses));
		},
	);
}

// Switching between nano-gpt models, non-nano-gpt providers, and no model.
{
	const file = routingFile("badge-switching");
	writeFileSync(file, JSON.stringify({ models: { "m-a": { provider: "provider-a" }, "m-b": { sort: "price" } } }), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const select = eventHandler(ext, "model_select") as (event: any, ctx: any) => any;

			const a = makeBadgeContext({ provider: "nano-gpt", id: "m-a" });
			await select({ type: "model_select" }, a.ctx);
			check("switch to pinned nano-gpt model shows pin", lastBadge(a.statuses) === "nano-gpt: provider-a", JSON.stringify(a.statuses));

			const b = makeBadgeContext({ provider: "nano-gpt", id: "m-b" });
			await select({ type: "model_select" }, b.ctx);
			check("switch to sorted nano-gpt model updates badge", lastBadge(b.statuses) === "nano-gpt: sort=price", JSON.stringify(b.statuses));

			const foreign = makeBadgeContext({ provider: "openai", id: "m-a" });
			await select({ type: "model_select" }, foreign.ctx);
			check(
				"switch to non-nano-gpt provider clears badge",
				foreign.statuses.length > 0 && lastBadge(foreign.statuses) === undefined,
				JSON.stringify(foreign.statuses),
			);

			const noModel = makeBadgeContext(undefined);
			await select({ type: "model_select" }, noModel.ctx);
			check(
				"undefined active model clears badge",
				noModel.statuses.length > 0 && lastBadge(noModel.statuses) === undefined,
				JSON.stringify(noModel.statuses),
			);

			const back = makeBadgeContext({ provider: "nano-gpt", id: "m-a" });
			await select({ type: "model_select" }, back.ctx);
			check("switching back shows badge again", lastBadge(back.statuses) === "nano-gpt: provider-a", JSON.stringify(back.statuses));
		},
	);
}

// session_start restores persisted routing into the badge (and clears it on default).
{
	const file = routingFile("badge-session-start");
	writeFileSync(file, JSON.stringify({ models: { "m-start": { provider: "provider-start" } } }), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const start = eventHandler(ext, "session_start") as (event: any, ctx: any) => any;
			const active = makeBadgeContext({ provider: "nano-gpt", id: "m-start" });
			await start({ type: "session_start" }, active.ctx);
			check(
				"session_start restores persisted routing badge",
				active.statuses.length > 0 && lastBadge(active.statuses) === "nano-gpt: provider-start",
				JSON.stringify(active.statuses),
			);

			writeFileSync(file, JSON.stringify({}), "utf8");
			const cleared = makeBadgeContext({ provider: "nano-gpt", id: "m-start" });
			await start({ type: "session_start" }, cleared.ctx);
			check(
				"session_start clears badge when persisted config has default routing",
				cleared.statuses.length > 0 && lastBadge(cleared.statuses) === undefined,
				JSON.stringify(cleared.statuses),
			);
		},
	);
}

// Env defaults (NANOGPT_PROVIDER_SORT / NANOGPT_PROVIDER_CACHING) feed the badge live.
{
	const file = routingFile("badge-env");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const select = eventHandler(ext, "model_select") as (event: any, ctx: any) => any;
			const initial = makeBadgeContext({ provider: "nano-gpt", id: "m-env" });
			await select({ type: "model_select" }, initial.ctx);
			check("no env defaults hides badge", lastBadge(initial.statuses) === undefined, JSON.stringify(initial.statuses));

			await withRoutingEnv({ NANOGPT_PROVIDER_SORT: "throughput", NANOGPT_PROVIDER_CACHING: "sticky" }, async () => {
				const both = makeBadgeContext({ provider: "nano-gpt", id: "m-env" });
				await select({ type: "model_select" }, both.ctx);
				check(
					"env sort+caching reflect in badge",
					lastBadge(both.statuses) === "nano-gpt: sort=throughput+sticky-cache",
					JSON.stringify(both.statuses),
				);
			});
			await withRoutingEnv({ NANOGPT_PROVIDER_SORT: "speed", NANOGPT_PROVIDER_CACHING: "false" }, async () => {
				const sortOnly = makeBadgeContext({ provider: "nano-gpt", id: "m-env" });
				await select({ type: "model_select" }, sortOnly.ctx);
				check("env sort only badge", lastBadge(sortOnly.statuses) === "nano-gpt: sort=speed", JSON.stringify(sortOnly.statuses));
			});
			await withRoutingEnv({ NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: "true" }, async () => {
				const cacheOnly = makeBadgeContext({ provider: "nano-gpt", id: "m-env" });
				await select({ type: "model_select" }, cacheOnly.ctx);
				check("env caching only badge", lastBadge(cacheOnly.statuses) === "nano-gpt: caching", JSON.stringify(cacheOnly.statuses));
			});
		},
	);
}

// Every mutating /nano-gpt command refreshes the badge immediately.
{
	const file = routingFile("badge-commands");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const start = eventHandler(ext, "session_start") as (event: any, ctx: any) => any;
			const active = makeBadgeContext({ provider: "nano-gpt", id: "m-cmd" });
			await start({ type: "session_start" }, active.ctx);
			const refreshAfter = async (
				args: string,
				label: string,
				expected: string | undefined,
				ctx = active.ctx,
				statuses = active.statuses,
			) => {
				const before = statuses.length;
				await run(args, ctx);
				check(
					`badge refreshed after ${label}`,
					statuses.length > before && lastBadge(statuses) === expected,
					JSON.stringify(statuses.slice(before)),
				);
			};

			await refreshAfter("sort price", "global sort", "nano-gpt: sort=price");
			await refreshAfter("caching on", "per-model caching on", "nano-gpt: sort=price+cache");
			await refreshAfter("caching sticky", "per-model caching sticky", "nano-gpt: sort=price+sticky-cache");
			await refreshAfter("use provider-pin", "use", "nano-gpt: provider-pin");
			await refreshAfter("clear", "clear", "nano-gpt: sort=price");
			await refreshAfter("sort --model latency", "per-model sort", "nano-gpt: sort=latency");
			await refreshAfter("sort --model clear", "per-model sort clear", "nano-gpt: sort=price");
			await refreshAfter("caching --global on", "global caching", "nano-gpt: sort=price+cache");
			await refreshAfter("caching --global clear", "global caching clear", "nano-gpt: sort=price");
			await refreshAfter("clear all", "clear all", undefined);

			const foreign = makeBadgeContext({ provider: "openai", id: "gpt-5" });
			await refreshAfter("sort speed", "global sort on non-nano-gpt model", undefined, foreign.ctx, foreign.statuses);
			await refreshAfter("clear all", "clear all on non-nano-gpt model", undefined, foreign.ctx, foreign.statuses);
		},
	);
}

// session_shutdown clears the badge.
{
	const file = routingFile("badge-shutdown");
	writeFileSync(file, JSON.stringify({ models: { "m-shut": { provider: "provider-shut" } } }), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const start = eventHandler(ext, "session_start") as (event: any, ctx: any) => any;
			const shutdown = eventHandler(ext, "session_shutdown") as (event: any, ctx: any) => any;
			const active = makeBadgeContext({ provider: "nano-gpt", id: "m-shut" });
			await start({ type: "session_start" }, active.ctx);
			check("badge shown before shutdown", lastBadge(active.statuses) === "nano-gpt: provider-shut", JSON.stringify(active.statuses));
			const before = active.statuses.length;
			await shutdown({ type: "session_shutdown" }, active.ctx);
			check(
				"session_shutdown clears badge",
				active.statuses.length > before && lastBadge(active.statuses) === undefined,
				JSON.stringify(active.statuses.slice(before)),
			);
		},
	);
}

// Missing UI, hasUI=false, and status API errors are absorbed.
{
	const file = routingFile("badge-safety");
	writeFileSync(file, JSON.stringify({ models: { "m-safe": { provider: "provider-safe" } } }), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const start = eventHandler(ext, "session_start") as (event: any, ctx: any) => any;
			const select = eventHandler(ext, "model_select") as (event: any, ctx: any) => any;
			const shutdown = eventHandler(ext, "session_shutdown") as (event: any, ctx: any) => any;
			const run = commandHandler(ext);

			// hasUI false: no status calls and no throws.
			const noUiFlag = makeBadgeContext({ provider: "nano-gpt", id: "m-safe" }, { hasUI: false });
			let threw = false;
			try {
				await start({ type: "session_start" }, noUiFlag.ctx);
				await select({ type: "model_select" }, noUiFlag.ctx);
				await run("sort price", noUiFlag.ctx);
				await run("clear all", noUiFlag.ctx);
				await shutdown({ type: "session_shutdown" }, noUiFlag.ctx);
			} catch {
				threw = true;
			}
			check("hasUI false never throws and skips status calls", !threw && noUiFlag.statuses.length === 0, JSON.stringify(noUiFlag.statuses));

			// Missing ui object entirely: absorbed.
			const noUiObject = makeBadgeContext({ provider: "nano-gpt", id: "m-safe" }, { ui: false });
			threw = false;
			try {
				await start({ type: "session_start" }, noUiObject.ctx);
				await select({ type: "model_select" }, noUiObject.ctx);
				await run("sort price", noUiObject.ctx);
				await shutdown({ type: "session_shutdown" }, noUiObject.ctx);
			} catch {
				threw = true;
			}
			check("missing ui object never throws", !threw, "");

			// setStatus throwing: absorbed on every lifecycle path and after commands.
			const throwing = makeBadgeContext(
				{ provider: "nano-gpt", id: "m-safe" },
				{ throwOnSetStatus: true },
			);
			threw = false;
			try {
				await start({ type: "session_start" }, throwing.ctx);
				await select({ type: "model_select" }, throwing.ctx);
				await run("use provider-safe", throwing.ctx);
				await shutdown({ type: "session_shutdown" }, throwing.ctx);
			} catch {
				threw = true;
			}
			check("setStatus throwing is absorbed on all badge paths", !threw && throwing.statuses.length === 0, JSON.stringify(throwing.statuses));
			check(
				"notifications still delivered when setStatus throws",
				throwing.notices.some((n) => /Pinned/i.test(n.message)),
				JSON.stringify(throwing.notices),
			);
		},
	);
}

// --- 8. live provider discovery + interactive picker (#13) ------------------
console.log("\n== live provider discovery + interactive picker ==");

const DISCOVERY_URL = "https://api.nano-gpt.com/api/models/z-ai%2Fglm-5.3/providers";

const DISCOVERY_PAYLOAD = {
	supportsProviderSelection: true,
	defaultPrice: { prompt: 0.2, completion: 0.8, unit: "per_million_tokens" },
	providers: [
		{
			provider: "chutes",
			available: true,
			pricing: { prompt: 0.25, completion: 1, unit: "per_million_tokens" },
			effectivePricing: { prompt: 0.2, completion: 0.8, unit: "per_million_tokens" },
			maxOutputTokens: 16_384,
			quantization: "fp8",
			tps: 45.2,
			ttftMs: 320,
			features: { promptCaching: true },
		},
		{
			provider: "nebius",
			available: true,
			pricing: { prompt: 0.5, completion: 1.5, unit: "per_million_tokens" },
			maxOutputTokens: 32_768,
			quantization: "bf16",
			tps: 30,
			ttftMs: 500,
			features: { promptCaching: false },
		},
		{
			provider: "downhost",
			available: false,
			pricing: { prompt: 0.1, completion: 0.3, unit: "per_million_tokens" },
			features: { promptCaching: false },
		},
	],
};

// Live response shape verified against api.nano-gpt.com (Per1kTokens pricing,
// nested effective_price/list_price under effectivePricing, supportsPromptCaching).
const LIVE_DISCOVERY_PAYLOAD = {
	supportsProviderSelection: true,
	defaultPrice: {
		inputPer1kTokens: 0.0008,
		outputPer1kTokens: 0.0037,
		cacheReadInputPer1kTokens: 0.00016,
	},
	providers: [
		{
			provider: "chutes",
			available: true,
			pricing: {
				inputPer1kTokens: 0.0009975,
				outputPer1kTokens: 0.0042,
				cacheReadInputPer1kTokens: 0.000168,
			},
			effectivePricing: {
				effective_price: {
					inputPer1kTokens: 0.0009975,
					outputPer1kTokens: 0.0042,
					cacheReadInputPer1kTokens: 0.000168,
				},
				list_price: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.005 },
				unit: "per_1k_tokens",
			},
			supportsPromptCaching: true,
			maxOutputTokens: 32_768,
			quantization: "fp8",
			tps: 42,
			ttftMs: 250,
			features: {},
		},
		{
			provider: "lists",
			available: true,
			effectivePricing: {
				effective_price: {},
				list_price: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.005 },
				unit: "per_1k_tokens",
			},
		},
		{
			provider: "directperk",
			available: true,
			pricing: { inputPer1kTokens: 0.0005, outputPer1kTokens: 0.002 },
			features: { promptCaching: false },
		},
	],
};

const CHUTES_LABEL = formatProviderOption(
	parseProviderDiscovery(DISCOVERY_PAYLOAD)!.providers[0],
	65_536,
);

function makePickerContext(
	model: any,
	script: Array<string | undefined>,
	options: {
		hasUI?: boolean;
		registryKey?: string;
		registryThrows?: boolean;
		noRegistry?: boolean;
		selectThrows?: boolean;
		noSelect?: boolean;
	} = {},
) {
	const notices: Array<{ message: string; type: string | undefined }> = [];
	const statuses: Array<[string, string | undefined]> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const queue = [...script];
	const ui: any = {
		notify: (message: string, type?: string) => {
			notices.push({ message, type });
		},
		setStatus: (key: string, text: string | undefined) => {
			statuses.push([key, text]);
		},
	};
	if (!options.noSelect) {
		ui.select = async (title: string, choices: string[]) => {
			selectCalls.push({ title, options: [...choices] });
			if (options.selectThrows) throw new Error("select boom");
			return queue.shift();
		};
	}
	const ctx: any = { hasUI: options.hasUI ?? true, model, ui };
	if (!options.noRegistry) {
		ctx.modelRegistry = {
			getApiKeyForProvider: async (_provider: string) => {
				if (options.registryThrows) throw new Error("registry boom");
				return options.registryKey;
			},
		};
	}
	return { ctx, notices, statuses, selectCalls };
}

// URL construction and defensive parsing (pure, no fetch).
{
	const liveExamples = [
		["moonshotai/kimi-k2.6", "https://api.nano-gpt.com/api/models/moonshotai%2Fkimi-k2.6/providers"],
		["deepseek/deepseek-v3.2", "https://api.nano-gpt.com/api/models/deepseek%2Fdeepseek-v3.2/providers"],
	];
	check(
		"providers URL encodes full canonical model id with %2F (live examples)",
		liveExamples.every(([id, expected]) => buildProvidersUrl(id) === expected),
		liveExamples.map(([id]) => buildProvidersUrl(id)).join(", "),
	);
	check(
		"providers URL encodes slash in canonical model id as %2F",
		buildProvidersUrl("z-ai/glm-5.3") === DISCOVERY_URL,
		buildProvidersUrl("z-ai/glm-5.3"),
	);
	const encoded = buildProvidersUrl("meta-llama/Llama 3.3 (70B)");
	check(
		"providers URL encodes the whole id as one path segment",
		encoded === "https://api.nano-gpt.com/api/models/meta-llama%2FLlama%203.3%20(70B)/providers" &&
			encoded.includes("%2F"),
		encoded,
	);
	const queryEncoded = buildProvidersUrl("openai/gpt?x=1&y=2");
	check(
		"providers URL encodes query characters inside the single segment",
		queryEncoded === "https://api.nano-gpt.com/api/models/openai%2Fgpt%3Fx%3D1%26y%3D2/providers",
		queryEncoded,
	);
	check(
		"discovery parse rejects non-object payloads",
		parseProviderDiscovery(null) === undefined &&
			parseProviderDiscovery([]) === undefined &&
			parseProviderDiscovery("nope") === undefined,
	);
	check(
		"discovery parse treats absent, null, or non-array providers as empty",
		parseProviderDiscovery({ supportsProviderSelection: false })?.providers.length === 0 &&
			parseProviderDiscovery({ providers: null })?.providers.length === 0 &&
			parseProviderDiscovery({ providers: "junk" })?.providers.length === 0,
	);
	const numericPrices = parseProviderDiscovery({
		defaultPrice: 0.4,
		providers: [{ provider: "numeric", pricing: 0.15 }],
	});
	check(
		"discovery parse accepts numeric prices per 1M",
		numericPrices?.defaultPrice?.prompt === 0.4 &&
			numericPrices.defaultPrice.completion === undefined &&
			numericPrices?.providers[0]?.pricing?.prompt === 0.15 &&
			numericPrices.providers[0]?.pricing?.completion === undefined,
		JSON.stringify(numericPrices),
	);
	const flagRows = parseProviderDiscovery({
		supportsProviderSelection: true,
		providers: [
			{ provider: "explicit-true", available: true },
			{ provider: "explicit-false", available: false },
			{ provider: "null-available", available: null },
			{ provider: "string-available", available: "true" },
		],
	});
	check(
		"discovery parse treats malformed availability as unavailable",
		flagRows?.providers[0]?.available === true &&
			flagRows?.providers[1]?.available === false &&
			flagRows?.providers[2]?.available === false &&
			flagRows?.providers[3]?.available === false,
		JSON.stringify(flagRows?.providers.map((p) => p.available)),
	);
	check(
		"discovery parse treats malformed supportsProviderSelection as false",
		parseProviderDiscovery({ supportsProviderSelection: null, providers: [] })?.supportsProviderSelection === false &&
			parseProviderDiscovery({ supportsProviderSelection: true, providers: [] })?.supportsProviderSelection === true,
	);
	const parsed = parseProviderDiscovery(DISCOVERY_PAYLOAD);
	check(
		"discovery parse keeps flags and rows",
		parsed?.supportsProviderSelection === true && parsed?.providers.length === 3,
		JSON.stringify(parsed),
	);
	check(
		"discovery parse prefers effectivePricing over pricing",
		parsed?.providers[0]?.pricing?.prompt === 0.2 && parsed?.providers[0]?.pricing?.completion === 0.8,
		JSON.stringify(parsed?.providers[0]),
	);
	check(
		"discovery parse reads features.promptCaching",
		parsed?.providers[0]?.promptCaching === true && parsed?.providers[1]?.promptCaching === false,
		JSON.stringify(parsed?.providers.map((p) => p.promptCaching)),
	);
	check(
		"discovery parse reads defaultPrice and availability",
		parsed?.defaultPrice?.prompt === 0.2 &&
			parsed?.defaultPrice?.completion === 0.8 &&
			parsed?.providers[2]?.available === false,
		JSON.stringify(parsed?.defaultPrice),
	);
	const defaults = parseProviderDiscovery({
		providers: [
			{ provider: "solo" },
			{ provider: "   " },
			"junk",
			{ provider: "perk", pricing: { prompt: 0.001, completion: 0.002, unit: "per_1k_tokens" } },
		],
	});
	check(
		"discovery parse defaults absent flag to selectable and available",
		defaults?.supportsProviderSelection === true && defaults?.providers[0]?.available === true,
		JSON.stringify(defaults),
	);
	check(
		"discovery parse skips invalid provider rows",
		defaults?.providers.length === 2 && defaults?.providers[1]?.provider === "perk",
		JSON.stringify(defaults?.providers.map((p) => p.provider)),
	);
	check(
		"discovery parse scales per-1k provider pricing",
		defaults?.providers[1]?.pricing?.prompt === 1 && defaults?.providers[1]?.pricing?.completion === 2,
		JSON.stringify(defaults?.providers[1]?.pricing),
	);
	check(
		"discovery parse reads explicit fixed route",
		parseProviderDiscovery({ supportsProviderSelection: false, providers: [] })?.supportsProviderSelection === false,
	);

	const live = parseProviderDiscovery(LIVE_DISCOVERY_PAYLOAD);
	check(
		"discovery parse reads live Per1kTokens defaultPrice scaled once",
		live?.defaultPrice?.prompt !== undefined &&
			Math.abs(live.defaultPrice.prompt - 0.8) < 1e-9 &&
			live.defaultPrice.completion !== undefined &&
			Math.abs(live.defaultPrice.completion - 3.7) < 1e-9,
		JSON.stringify(live?.defaultPrice),
	);
	check(
		"discovery parse reads live nested effective_price Per1kTokens without double-scaling",
		live?.providers[0]?.pricing?.prompt !== undefined &&
			Math.abs(live.providers[0].pricing.prompt - 0.9975) < 1e-9 &&
			live.providers[0].pricing.completion !== undefined &&
			Math.abs(live.providers[0].pricing.completion - 4.2) < 1e-9,
		JSON.stringify(live?.providers[0]?.pricing),
	);
	check(
		"discovery parse reads live direct pricing Per1kTokens",
		live?.providers[2]?.pricing?.prompt !== undefined &&
			Math.abs(live.providers[2].pricing.prompt - 0.5) < 1e-9 &&
			live.providers[2].pricing.completion !== undefined &&
			Math.abs(live.providers[2].pricing.completion - 2) < 1e-9,
		JSON.stringify(live?.providers[2]?.pricing),
	);
	check(
		"discovery parse falls back to list_price when effective_price is empty",
		live?.providers[1]?.pricing?.prompt !== undefined &&
			Math.abs(live.providers[1].pricing.prompt - 1) < 1e-9 &&
			live.providers[1].pricing.completion !== undefined &&
			Math.abs(live.providers[1].pricing.completion - 5) < 1e-9,
		JSON.stringify(live?.providers[1]?.pricing),
	);
	check(
		"discovery prompt caching falls back to top-level supportsPromptCaching",
		live?.providers[0]?.promptCaching === true &&
			live?.providers[2]?.promptCaching === false,
		JSON.stringify(live?.providers.map((provider) => provider.promptCaching)),
	);
	const liveRow = formatProviderOption(live!.providers[0], 65_536);
	check(
		"live provider row shows Per1kTokens prices as per-1M rates",
		liveRow.includes("$0.9975/$4.2 per 1M") && liveRow.includes("prompt-cache: yes"),
		liveRow,
	);

	const row = formatProviderOption(parsed!.providers[0], 65_536);
	check("provider row starts with id", row.startsWith("chutes "), row);
	check("provider row shows live pricing", row.includes("$0.2/$0.8 per 1M"), row);
	check("provider row shows prompt-cache support", row.includes("prompt-cache: yes"), row);
	check("provider row shows tps", row.includes("45.2 tps"), row);
	check("provider row shows ttft", row.includes("320 ms TTFT"), row);
	check("provider row shows quantization", row.includes("quant fp8"), row);
	check("provider row shows maxOutputTokens below catalog cap", row.includes("max out 16384"), row);
	const cappedRow = formatProviderOption(parsed!.providers[0], 8192);
	check("provider row omits maxOutputTokens at/above catalog cap", !cappedRow.includes("max out"), cappedRow);
	const noCacheRow = formatProviderOption(parsed!.providers[1], 65_536);
	check("provider row reports missing prompt cache", noCacheRow.includes("prompt-cache: no"), noCacheRow);
}

// Discovery URL, auth header preference, env fallback, and no-key request.
{
	const file = routingFile("picker-auth");
	writeFileSync(file, JSON.stringify({}), "utf8");
	const baseEnv = { NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined };
	await withRoutingEnv({ ...baseEnv, NANOGPT_API_KEY: "sk-env" }, async () => {
		const ext = createExtension();
		const run = commandHandler(ext);
		const model = { provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 };

		const restoreRegistry = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
		try {
			const picker = makePickerContext(model, [undefined], { registryKey: "sk-registry" });
			await run("", picker.ctx);
			check("picker fetches canonical providers URL", fetchCalls[0]?.url === DISCOVERY_URL, fetchCalls[0]?.url);
			check("picker uses GET", fetchCalls[0]?.init?.method === "GET", JSON.stringify(fetchCalls[0]?.init?.method));
			check(
				"picker prefers registry key over env key",
				fetchCalls[0]?.init?.headers?.Authorization === "Bearer sk-registry",
				JSON.stringify(fetchCalls[0]?.init?.headers),
			);
		} finally {
			restoreRegistry();
		}

		const restoreEnv = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
		try {
			const picker = makePickerContext(model, [undefined]);
			await run("", picker.ctx);
			check(
				"picker falls back to env key when registry has none",
				fetchCalls[0]?.init?.headers?.Authorization === "Bearer sk-env",
				JSON.stringify(fetchCalls[0]?.init?.headers),
			);
		} finally {
			restoreEnv();
		}

		const restoreThrow = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
		try {
			const picker = makePickerContext(model, [undefined], { registryThrows: true });
			await run("", picker.ctx);
			check(
				"rejecting registry falls back to env key",
				fetchCalls[0]?.init?.headers?.Authorization === "Bearer sk-env",
				JSON.stringify(fetchCalls[0]?.init?.headers),
			);
		} finally {
			restoreThrow();
		}
	});
	await withRoutingEnv({ ...baseEnv, NANOGPT_API_KEY: undefined }, async () => {
		const ext = createExtension();
		const run = commandHandler(ext);
		const model = { provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 8192 };
		const restore = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
		try {
			const picker = makePickerContext(model, [undefined]);
			await run("", picker.ctx);
			check(
				"no key sends no Authorization header",
				fetchCalls[0]?.init?.headers?.Authorization === undefined,
				JSON.stringify(fetchCalls[0]?.init?.headers),
			);
		} finally {
			restore();
		}
	});
}

// Picker menu contents, pin selection, persistence, badge refresh, catalog isolation.
{
	const file = routingFile("picker-pin");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{
			NANOGPT_PROVIDER_CONFIG: file,
			NANOGPT_PROVIDER_SORT: undefined,
			NANOGPT_PROVIDER_CACHING: undefined,
			NANOGPT_API_KEY: "sk-env",
		},
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const model = {
				provider: "nano-gpt",
				id: "z-ai/glm-5.3",
				maxTokens: 65_536,
				cost: { input: 0.5, output: 1.5, cacheRead: 0.5, cacheWrite: 0.5 },
			};
			const modelSnapshot = JSON.stringify(model);

			const restore = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, [undefined]);
				await run("", picker.ctx);
				const options = picker.selectCalls[0]?.options ?? [];
				check(
					"picker title names the active model and default price",
					/z-ai\/glm-5\.3/.test(picker.selectCalls[0]?.title ?? "") &&
						picker.selectCalls[0]?.title.includes("$0.2/$0.8 per 1M"),
					picker.selectCalls[0]?.title,
				);
				check(
					"picker lists available provider with full live metadata",
					options.some(
						(o) =>
							o.startsWith("chutes ") &&
							o.includes("$0.2/$0.8 per 1M") &&
							o.includes("prompt-cache: yes") &&
							o.includes("45.2 tps") &&
							o.includes("320 ms TTFT") &&
							o.includes("quant fp8") &&
							o.includes("max out 16384"),
					),
					JSON.stringify(options),
				);
				check(
					"picker lists second provider",
					options.some((o) => o.startsWith("nebius ") && o.includes("prompt-cache: no")),
					JSON.stringify(options),
				);
				check(
					"picker excludes unavailable providers",
					!options.some((o) => o.includes("downhost")),
					JSON.stringify(options),
				);
				check(
					"picker offers Auto, Sort…, and Caching…",
					options.includes("Auto (clear pin)") && options.includes("Sort…") && options.includes("Caching…"),
					JSON.stringify(options),
				);
				check("cancelled picker writes no config", JSON.stringify(readJsonIfAny(file)) === "{}", JSON.stringify(readJsonIfAny(file)));
				check("cancelled picker leaves badge untouched", picker.statuses.length === 0, JSON.stringify(picker.statuses));

				const restoreLive = stubFetch(() => jsonResponse(LIVE_DISCOVERY_PAYLOAD));
				try {
					const livePicker = makePickerContext(model, [undefined]);
					await run("", livePicker.ctx);
					const liveTitle = livePicker.selectCalls[0]?.title ?? "";
					const liveOptions = livePicker.selectCalls[0]?.options ?? [];
					check(
						"live picker title shows defaultPrice Per1kTokens as per-1M rates",
						liveTitle.includes("$0.8/$3.7 per 1M"),
						liveTitle,
					);
					check(
						"live picker provider row shows nested effective_price per-1M rates",
						liveOptions.some(
							(option) =>
								option.startsWith("chutes ") &&
								option.includes("$0.9975/$4.2 per 1M") &&
								option.includes("prompt-cache: yes"),
						),
						JSON.stringify(liveOptions),
					);
				} finally {
					restoreLive();
				}
			} finally {
				restore();
			}

			const restorePin = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, [CHUTES_LABEL]);
				await run("", picker.ctx);
				const saved = readJsonIfAny(file);
				check(
					"picker pin persists provider for active model",
					saved?.models?.["z-ai/glm-5.3"]?.provider === "chutes",
					JSON.stringify(saved),
				);
				check(
					"picker pin notifies PAYG markup warning",
					picker.notices.some((n) => n.type === "warning" && /PAYG/i.test(n.message) && /5%/.test(n.message) && /markup/i.test(n.message)),
					JSON.stringify(picker.notices),
				);
				check(
					"picker pin refreshes footer badge",
					lastBadge(picker.statuses) === "nano-gpt: chutes",
					JSON.stringify(picker.statuses),
				);
				check(
					"picker pin leaves cached catalog model costs untouched",
					JSON.stringify(model) === modelSnapshot,
					JSON.stringify(model),
				);
			} finally {
				restorePin();
			}
		},
	);
}

// Auto (clear pin) removes only the pin and keeps sort/caching overrides.
{
	const file = routingFile("picker-auto");
	writeFileSync(
		file,
		JSON.stringify({ models: { "z-ai/glm-5.3": { provider: "chutes", sort: "price", caching: "on" } } }),
		"utf8",
	);
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const restore = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(
					{ provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 },
					["Auto (clear pin)"],
				);
				await run("", picker.ctx);
				const saved = readJsonIfAny(file);
				check(
					"Auto clears the provider pin",
					saved?.models?.["z-ai/glm-5.3"]?.provider === undefined,
					JSON.stringify(saved),
				);
				check(
					"Auto keeps per-model sort and caching",
					saved?.models?.["z-ai/glm-5.3"]?.sort === "price" && saved?.models?.["z-ai/glm-5.3"]?.caching === "on",
					JSON.stringify(saved),
				);
				check(
					"Auto notifies and refreshes badge",
					picker.notices.some((n) => /auto/i.test(n.message)) &&
						lastBadge(picker.statuses) === "nano-gpt: sort=price+cache",
					JSON.stringify({ notices: picker.notices, statuses: picker.statuses }),
				);
			} finally {
				restore();
			}
		},
	);
}

// Sort… nested menu: per-model, global, clear, and cancellation.
{
	const file = routingFile("picker-sort");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const model = { provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 };

			const restoreModel = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Sort…", "Model sort: price"]);
				await run("", picker.ctx);
				check(
					"Sort… opens a nested sort menu",
					picker.selectCalls.length === 2 && /provider\.sort/.test(picker.selectCalls[1]?.title ?? ""),
					JSON.stringify(picker.selectCalls.map((c) => c.title)),
				);
				const nested = picker.selectCalls[1]?.options ?? [];
				check(
					"nested sort menu lists per-model values and clear",
					ALL_SORT_VALUES.every((v) => nested.includes(`Model sort: ${v}`)) && nested.includes("Model sort: clear"),
					JSON.stringify(nested),
				);
				check(
					"nested sort menu lists global values and clear",
					ALL_SORT_VALUES.every((v) => nested.includes(`Global sort: ${v}`)) && nested.includes("Global sort: clear"),
					JSON.stringify(nested),
				);
				check(
					"Sort… persists per-model sort",
					readJsonIfAny(file)?.models?.["z-ai/glm-5.3"]?.sort === "price",
					JSON.stringify(readJsonIfAny(file)),
				);
				check(
					"Sort… warns PAYG for ranking sort",
					picker.notices.some((n) => n.type === "warning" && /PAYG/i.test(n.message)),
					JSON.stringify(picker.notices),
				);
				check(
					"Sort… refreshes badge",
					lastBadge(picker.statuses) === "nano-gpt: sort=price",
					JSON.stringify(picker.statuses),
				);
			} finally {
				restoreModel();
			}

			const restoreGlobal = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Sort…", "Global sort: latency"]);
				await run("", picker.ctx);
				check(
					"Sort… sets global sort",
					readJsonIfAny(file)?.sort === "latency",
					JSON.stringify(readJsonIfAny(file)),
				);
			} finally {
				restoreGlobal();
			}

			const restoreClear = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Sort…", "Model sort: clear"]);
				await run("", picker.ctx);
				const saved = readJsonIfAny(file);
				check(
					"Sort… clears the per-model sort override",
					saved?.models?.["z-ai/glm-5.3"] === undefined && saved?.sort === "latency",
					JSON.stringify(saved),
				);
			} finally {
				restoreClear();
			}

			const restoreCancel = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const before = JSON.stringify(readJsonIfAny(file));
				const picker = makePickerContext(model, ["Sort…", undefined]);
				await run("", picker.ctx);
				check(
					"cancelled nested sort menu changes nothing",
					JSON.stringify(readJsonIfAny(file)) === before && picker.statuses.length === 0,
					JSON.stringify(readJsonIfAny(file)),
				);
			} finally {
				restoreCancel();
			}
		},
	);
}

// Caching… nested menu: per-model, global warning, clear, and cancellation.
{
	const file = routingFile("picker-caching");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const model = { provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 };

			const restoreModel = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Caching…", "Model caching: sticky"]);
				await run("", picker.ctx);
				check(
					"Caching… opens a nested caching menu",
					picker.selectCalls.length === 2 && /cache/i.test(picker.selectCalls[1]?.title ?? ""),
					JSON.stringify(picker.selectCalls.map((c) => c.title)),
				);
				const nested = picker.selectCalls[1]?.options ?? [];
				check(
					"nested caching menu lists per-model modes and clear",
					["off", "on", "sticky"].every((m) => nested.includes(`Model caching: ${m}`)) &&
						nested.includes("Model caching: clear"),
					JSON.stringify(nested),
				);
				check(
					"nested caching menu lists global modes and clear",
					["off", "on", "sticky"].every((m) => nested.includes(`Global caching: ${m}`)) &&
						nested.includes("Global caching: clear"),
					JSON.stringify(nested),
				);
				check(
					"Caching… persists per-model sticky",
					readJsonIfAny(file)?.models?.["z-ai/glm-5.3"]?.caching === "sticky",
					JSON.stringify(readJsonIfAny(file)),
				);
				check(
					"Caching… refreshes badge",
					lastBadge(picker.statuses) === "nano-gpt: sticky-cache",
					JSON.stringify(picker.statuses),
				);
			} finally {
				restoreModel();
			}

			const restoreGlobalOn = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Caching…", "Global caching: on"]);
				await run("", picker.ctx);
				check(
					"Caching… sets global caching on",
					readJsonIfAny(file)?.caching === "on",
					JSON.stringify(readJsonIfAny(file)),
				);
				check(
					"Caching… global on warns about cache-capable providers",
					picker.notices.some(
						(n) => n.type === "warning" && /cache-capable/i.test(n.message) && /caching: true/i.test(n.message),
					),
					JSON.stringify(picker.notices),
				);
			} finally {
				restoreGlobalOn();
			}

			const restoreGlobalClear = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Caching…", "Global caching: clear"]);
				await run("", picker.ctx);
				check(
					"Caching… clears global caching",
					readJsonIfAny(file)?.caching === undefined,
					JSON.stringify(readJsonIfAny(file)),
				);
			} finally {
				restoreGlobalClear();
			}

			const restoreCancel = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const before = JSON.stringify(readJsonIfAny(file));
				const picker = makePickerContext(model, ["Caching…", undefined]);
				await run("", picker.ctx);
				check(
					"cancelled nested caching menu changes nothing",
					JSON.stringify(readJsonIfAny(file)) === before && picker.statuses.length === 0,
					JSON.stringify(readJsonIfAny(file)),
				);
			} finally {
				restoreCancel();
			}
		},
	);
}

// Fixed-route models: inform instead of pins; Sort…/Caching…/Status stay available.
{
	const FIXED_PAYLOAD = {
		supportsProviderSelection: false,
		providers: [{ provider: "should-not-show", available: true, pricing: { prompt: 0.1, completion: 0.2 } }],
	};
	const file = routingFile("picker-fixed");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const model = { provider: "nano-gpt", id: "fixed/route-model", maxTokens: 32_768 };

			const restoreMenu = stubFetch(() => jsonResponse(FIXED_PAYLOAD));
			try {
				const picker = makePickerContext(model, [undefined]);
				await run("", picker.ctx);
				check(
					"fixed-route model informs user instead of offering pins",
					picker.notices.some((n) => /fixed upstream route/i.test(n.message) && /not offered/i.test(n.message)),
					JSON.stringify(picker.notices),
				);
				const options = picker.selectCalls[0]?.options ?? [];
				check(
					"fixed-route menu omits provider pins and Auto",
					!options.some((o) => o.includes("should-not-show")) && !options.includes("Auto (clear pin)"),
					JSON.stringify(options),
				);
				check(
					"fixed-route menu offers Sort…, Caching…, and Status",
					options.includes("Sort…") && options.includes("Caching…") && options.includes("Status") && options.length === 3,
					JSON.stringify(options),
				);
				check(
					"fixed-route menu title names the fixed route",
					/fixed upstream route/.test(picker.selectCalls[0]?.title ?? ""),
					picker.selectCalls[0]?.title,
				);
			} finally {
				restoreMenu();
			}

			const restoreBare = stubFetch(() => jsonResponse({ supportsProviderSelection: false }));
			try {
				const picker = makePickerContext(model, [undefined]);
				await run("", picker.ctx);
				const options = picker.selectCalls[0]?.options ?? [];
				check(
					"fixed-route payload without providers still shows notice and menu",
					picker.notices.some((n) => /fixed upstream route/i.test(n.message)) &&
						options.length === 3 &&
						options.includes("Sort…") &&
						options.includes("Caching…") &&
						options.includes("Status"),
					JSON.stringify({ notices: picker.notices, options }),
				);
			} finally {
				restoreBare();
			}

			const restoreSort = stubFetch(() => jsonResponse(FIXED_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Sort…", "Model sort: speed"]);
				await run("", picker.ctx);
				check(
					"fixed-route model still allows per-model sort",
					readJsonIfAny(file)?.models?.["fixed/route-model"]?.sort === "speed",
					JSON.stringify(readJsonIfAny(file)),
				);
			} finally {
				restoreSort();
			}

			const restoreCaching = stubFetch(() => jsonResponse(FIXED_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Caching…", "Model caching: on"]);
				await run("", picker.ctx);
				check(
					"fixed-route model still allows caching",
					readJsonIfAny(file)?.models?.["fixed/route-model"]?.caching === "on",
					JSON.stringify(readJsonIfAny(file)),
				);
			} finally {
				restoreCaching();
			}

			const restoreStatus = stubFetch(() => jsonResponse(FIXED_PAYLOAD));
			try {
				const picker = makePickerContext(model, ["Status"]);
				await run("", picker.ctx);
				check(
					"fixed-route Status shows the routing report",
					picker.notices.some((n) => /nano-gpt routing for fixed\/route-model/.test(n.message)),
					JSON.stringify(picker.notices),
				);
			} finally {
				restoreStatus();
			}
		},
	);
}

// Non-UI, non-nano-gpt, missing select, and no-model fallbacks make no request.
{
	const file = routingFile("picker-fallback");
	writeFileSync(file, JSON.stringify({ models: { "z-ai/glm-5.3": { provider: "chutes" } } }), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const restore = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const noUi = makePickerContext(
					{ provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 },
					[],
					{ hasUI: false },
				);
				await run("", noUi.ctx);
				check(
					"non-UI falls back to the status report",
					noUi.notices.some(
						(n) => /nano-gpt routing for z-ai\/glm-5\.3/.test(n.message) && /provider pin: chutes/.test(n.message),
					),
					JSON.stringify(noUi.notices),
				);
				check(
					"non-UI makes no discovery request or dialog",
					fetchCalls.length === 0 && noUi.selectCalls.length === 0,
					JSON.stringify(fetchCalls),
				);

				const foreign = makePickerContext({ provider: "openai", id: "gpt-5", maxTokens: 8192 }, []);
				await run("", foreign.ctx);
				check(
					"non-nano-gpt model falls back to status without discovery",
					foreign.notices.some((n) => /not a nano-gpt/i.test(n.message)) && fetchCalls.length === 0,
					JSON.stringify(foreign.notices),
				);

				const noSelect = makePickerContext(
					{ provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 },
					[],
					{ noSelect: true },
				);
				await run("", noSelect.ctx);
				check(
					"missing select capability falls back to status without discovery",
					noSelect.notices.some((n) => /nano-gpt routing for z-ai\/glm-5\.3/.test(n.message)) && fetchCalls.length === 0,
					JSON.stringify(noSelect.notices),
				);

				const noModel = makePickerContext(undefined, []);
				await run("", noModel.ctx);
				check(
					"no active model falls back to status without discovery",
					noModel.notices.some((n) => /no active model/i.test(n.message)) && fetchCalls.length === 0,
					JSON.stringify(noModel.notices),
				);
			} finally {
				restore();
			}
		},
	);
}

// Discovery failure absorption: HTTP, network throw, malformed JSON, bad shape, timeout.
{
	const file = routingFile("picker-errors");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{
			NANOGPT_PROVIDER_CONFIG: file,
			NANOGPT_PROVIDER_SORT: undefined,
			NANOGPT_PROVIDER_CACHING: undefined,
			NANOGPT_API_KEY: "sk-env",
		},
		async () => {
			const ext = createExtension();
			const run = commandHandler(ext);
			const model = { provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 };

			const restoreHttp = stubFetch(() => jsonResponse({ error: "boom" }, 503));
			try {
				const picker = makePickerContext(model, []);
				let threw = false;
				try {
					await run("", picker.ctx);
				} catch {
					threw = true;
				}
				check(
					"HTTP non-OK discovery absorbed with informative notice",
					!threw && picker.notices.some((n) => n.type === "warning" && /HTTP 503/.test(n.message)),
					JSON.stringify(picker.notices),
				);
				check(
					"HTTP non-OK falls back to status report",
					picker.notices.some((n) => /nano-gpt routing for z-ai\/glm-5\.3/.test(n.message)),
					JSON.stringify(picker.notices),
				);
				check("HTTP non-OK opens no picker dialog", picker.selectCalls.length === 0, JSON.stringify(picker.selectCalls));
			} finally {
				restoreHttp();
			}

			const restoreThrow = stubFetch(() => {
				throw new Error("network down");
			});
			try {
				const picker = makePickerContext(model, []);
				let threw = false;
				try {
					await run("", picker.ctx);
				} catch {
					threw = true;
				}
				check(
					"network throw absorbed with informative notice",
					!threw && picker.notices.some((n) => n.type === "warning" && /network down/.test(n.message)),
					JSON.stringify(picker.notices),
				);
			} finally {
				restoreThrow();
			}

			const restoreMalformed = stubFetch(
				() => new Response("not json at all", { status: 200, headers: { "content-type": "application/json" } }),
			);
			try {
				const picker = makePickerContext(model, []);
				let threw = false;
				try {
					await run("", picker.ctx);
				} catch {
					threw = true;
				}
				check(
					"malformed JSON absorbed with informative notice",
					!threw && picker.notices.some((n) => n.type === "warning" && /malformed JSON/.test(n.message)),
					JSON.stringify(picker.notices),
				);
			} finally {
				restoreMalformed();
			}

			const restoreShape = stubFetch(() => jsonResponse(null));
			try {
				const picker = makePickerContext(model, []);
				let threw = false;
				try {
					await run("", picker.ctx);
				} catch {
					threw = true;
				}
				check(
					"unexpected payload shape absorbed with informative notice",
					!threw && picker.notices.some((n) => n.type === "warning" && /unexpected response shape/.test(n.message)),
					JSON.stringify(picker.notices),
				);
			} finally {
				restoreShape();
			}

			const originalFetch = globalThis.fetch;
			globalThis.fetch = ((_input: any, init: any) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
				})) as typeof fetch;
			let timeoutResult: any;
			let timeoutThrew = false;
			try {
				timeoutResult = await discoverProviders("z-ai/glm-5.3", { timeoutMs: 5 });
			} catch {
				timeoutThrew = true;
			} finally {
				globalThis.fetch = originalFetch;
			}
			check(
				"discovery timeout absorbed as an error result",
				!timeoutThrew && timeoutResult?.ok === false && /timed out|aborted/i.test(timeoutResult.error),
				JSON.stringify(timeoutResult),
			);

			const restoreSelectThrow = stubFetch(() => jsonResponse(DISCOVERY_PAYLOAD));
			try {
				const picker = makePickerContext(model, [], { selectThrows: true });
				let threw = false;
				try {
					await run("", picker.ctx);
				} catch {
					threw = true;
				}
				check("select dialog error absorbed", !threw, JSON.stringify(picker.notices));
			} finally {
				restoreSelectThrow();
			}
		},
	);
}

// Discovery never runs at registration, in lifecycle handlers, or in refreshModels.
{
	const file = routingFile("picker-no-fetch");
	writeFileSync(file, JSON.stringify({}), "utf8");
	await withRoutingEnv(
		{ NANOGPT_PROVIDER_CONFIG: file, NANOGPT_PROVIDER_SORT: undefined, NANOGPT_PROVIDER_CACHING: undefined },
		async () => {
			const restore = stubFetch(() => {
				throw new Error("fetch should not be called");
			});
			try {
				const ext = createExtension();
				check("factory registration makes no discovery request", fetchCalls.length === 0, JSON.stringify(fetchCalls));
				const provider = ext.providers.find((p) => p.name === "nano-gpt")?.config;
				await provider.refreshModels(makeContext({ allowNetwork: false, stored: undefined }));
				check("offline refreshModels makes no request", fetchCalls.length === 0, JSON.stringify(fetchCalls));

				const start = eventHandler(ext, "session_start") as any;
				const select = eventHandler(ext, "model_select") as any;
				const shutdown = eventHandler(ext, "session_shutdown") as any;
				const badge = makeBadgeContext({ provider: "nano-gpt", id: "z-ai/glm-5.3" });
				await start({ type: "session_start" }, badge.ctx);
				await select({ type: "model_select" }, badge.ctx);
				await shutdown({ type: "session_shutdown" }, badge.ctx);
				check("lifecycle handlers make no discovery request", fetchCalls.length === 0, JSON.stringify(fetchCalls));

				const run = commandHandler(ext);
				const active = makePickerContext(
					{ provider: "nano-gpt", id: "z-ai/glm-5.3", maxTokens: 65_536 },
					[],
				);
				await run("use provider-alpha", active.ctx);
				await run("status", active.ctx);
				await run("sort price", active.ctx);
				await run("caching on", active.ctx);
				await run("clear", active.ctx);
				const completions = ext.command("nano-gpt")?.options?.getArgumentCompletions as any;
				await completions?.("");
				check(
					"direct subcommands and completions make no discovery request",
					fetchCalls.length === 0,
					JSON.stringify(fetchCalls),
				);
			} finally {
				restore();
			}

			const restoreCatalog = stubFetch(() => jsonResponse(CATALOG));
			try {
				const ext = createExtension();
				const provider = ext.providers.find((p) => p.name === "nano-gpt")?.config;
				await provider.refreshModels(
					makeContext({ force: true, credential: { type: "api_key", key: "sk-stored" } }),
				);
				check(
					"refreshModels only calls the catalog endpoint",
					fetchCalls.length === 1 &&
						fetchCalls[0]?.url.startsWith("https://api.nano-gpt.com/api/v1/models") &&
						!fetchCalls.some((c) => c.url.includes("/providers")),
					JSON.stringify(fetchCalls.map((c) => c.url)),
				);
			} finally {
				restoreCatalog();
			}
		},
	);
}

rmSync(routingTempRoot, { recursive: true, force: true });

// -----------------------------------------------------------------------------
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
