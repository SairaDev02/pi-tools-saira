/**
 * Functional tests for pi-nano-gpt-provider.
 * Run: node --experimental-strip-types tests/nano-gpt-provider.test.ts
 *
 * Covers detailed-catalog mapping (capabilities, context/output limits, at-cost
 * pricing including per-1k cache rates), snapshot persistence and restore,
 * catalog sort selection, and every refresh failure path — all against a
 * stubbed fetch, no pi runtime needed.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import nanoGptProvider, {
	buildModelsUrl,
	mapNanoGptModel,
	modelsFromStored,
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
			check("empty args notify usage cleanly", notices.length === 1, JSON.stringify(notices));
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

rmSync(routingTempRoot, { recursive: true, force: true });

// -----------------------------------------------------------------------------
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
