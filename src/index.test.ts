import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { loadConfig } from "./config";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "./index";
import type { WebSearchTool } from "./search-tool";

const envNames = [
	"PI_CODING_AGENT_DIR", "BRAVE_API_KEY", "EXA_API_KEY", "EXA_WORK_API_KEY", "DEEPSEEK_API_KEY", "PARALLEL_API_KEY",
	"X_API_BEARER_TOKEN", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PI_SEARCH_CLOUDFLARE_PROVIDER",
	"PI_SEARCH_ALLOW_METERED",
	"PI_SEARCH_CLOUDFLARE_GATEWAY_ID", "PI_SEARCH_CLOUDFLARE_BYOK_ALIAS",
	"PI_SEARCH_PROVIDER", "PI_SEARCH_MODEL", "PI_SEARCH_FALLBACK_PROVIDERS",
] as const;

const shutdowns: (() => Promise<void>)[] = [];
const quote = (value: string) => process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;

async function register() {
	const names: string[] = [];
	const commands: string[] = [];
	const schemas: string[][] = [];
	const tools = new Map<string, WebSearchTool>();
	let shutdown = async () => {};
	let xCommand: (args: string, ctx: never) => Promise<void>;
	await extension({
		on(name: string, handler: () => Promise<void>) { if (name === "session_shutdown") shutdown = handler; },
		registerCommand(name: string, options: { handler: typeof xCommand }) { commands.push(name); xCommand = options.handler; },
		registerTool(tool: WebSearchTool) {
			names.push(tool.name);
			tools.set(tool.name, tool);
			if (tool.name !== "web_fetch") schemas.push(Object.keys(tool.parameters.properties));
		},
	} as never);
	shutdowns.push(shutdown);
	const search = (signal?: AbortSignal) => tools.get("web_search")!.execute("test-call", { query: "q" }, signal, undefined, { modelRegistry: { getAvailable: () => [] } } as never);
	return { names, commands, schemas, tools, search, shutdown, xCommand: xCommand! };
}

describe("extension registration", () => {
	let dir: string;
	let previous: (string | undefined)[];
	let previousFetch: typeof fetch;

	async function configure(...providers: (string | { provider: string; credential: string })[]) {
		await mkdir(join(dir, "pi-search"), { recursive: true });
		await writeFile(join(dir, "pi-search", "config.json"), JSON.stringify({ search: { providers } }));
	}

	beforeEach(async () => {
		previousFetch = globalThis.fetch;
		globalThis.fetch = (async () => { throw new Error("Unexpected network request in registration test"); }) as unknown as typeof fetch;
		previous = envNames.map((key) => process.env[key]);
		for (const key of envNames) delete process.env[key];
		dir = await mkdtemp(join(tmpdir(), "pi-search-registration-test-"));
		process.env.PI_CODING_AGENT_DIR = dir;
	});
	afterEach(async () => {
		await Promise.all(shutdowns.splice(0).map((shutdown) => shutdown()));
		globalThis.fetch = previousFetch;
		envNames.forEach((key, index) => {
			if (previous[index] === undefined) delete process.env[key];
			else process.env[key] = previous[index];
		});
		await rm(dir, { recursive: true, force: true });
	});

	it("only suggests batching when an eligible batch adapter is configured", async () => {
		await configure("parallel/fast", "native");
		expect((await register()).tools.get("web_search")!.description).toContain("Use a single query");
		process.env.PARALLEL_API_KEY = "test";
		expect((await register()).tools.get("web_search")!.description).toContain("Batch related");
	});

	it("rejects retired HTML extraction controls even when disabled", async () => {
		for (const name of ["PI_SEARCH_FIRECRAWL_LOCAL", "PI_SEARCH_ALLOW_REMOTE_EXTRACTION"]) {
			await expect(loadConfig(dir, { [name]: "0" })).rejects.toThrow(`Remove ${name}`);
		}
		await mkdir(join(dir, "pi-search"));
		for (const fetch of [{}, { firecrawlLocal: false }, { allowRemoteExtraction: true }]) {
			await writeFile(join(dir, "pi-search", "config.json"), JSON.stringify({ fetch }));
			await expect(loadConfig(dir, {})).rejects.toThrow("Remove fetch from pi-search/config.json");
		}
	});

	it("registers only search and fetch", async () => {
		const { names, commands } = await register();
		expect(names).toEqual(["web_search", "web_fetch"]);
		expect(commands).toEqual(["search-x"]);
	});

	it("keeps the agent schema independent of credentials and rejects legacy billing overrides before I/O", async () => {
		process.env.EXA_API_KEY = "test-key";
		process.env.BRAVE_API_KEY = "test-key";
		const { schemas, tools } = await register();
		expect(schemas).toEqual([["query", "objective", "maxResults", "domains", "dateRange", "mode", "x"]]);
		for (const extra of [{ advanced: { provider: "exa" } }, { provider: "brave" }, { fetch: {} }]) {
			await expect(tools.get("web_search")!.execute("invalid", { query: "q", ...extra } as never, undefined, undefined, {} as never)).rejects.toMatchObject({ code: "WEB_SEARCH_INVALID_REQUEST" });
		}
	});

	it("does not execute configured commands at registration or X status", async () => {
		await configure("exa/lite");
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ EXA_API_KEY: "!exit 7" }));
		const { xCommand, shutdown } = await register();
		const notices: string[] = [];
		await xCommand("status", { ui: { notify: (text: string) => notices.push(text) } } as never);
		expect(notices[0]).toContain("X access: auto");
		await shutdown();
	});

	it("resolves only the selected provider, shares concurrent command results, and preserves command/env precedence", async () => {
		await mkdir(join(dir, "pi-search"));
		const script = join(dir, "credential.cjs");
		await writeFile(script, 'require("node:fs").appendFileSync("runs", "1"); process.stdout.write("  " + process.env.EXA_API_KEY + "-command\\n");');
		process.env.EXA_API_KEY = "env-test";
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({
			EXA_API_KEY: `!${quote(process.execPath)} ${quote(script)}`,
			BRAVE_API_KEY: "!exit 7",
		}));
		const keys: string[] = [];
		globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
			keys.push(new Headers(init.headers).get("x-api-key")!);
			return Response.json({ results: [{ url: "https://example.com/", title: "Example" }] });
		}) as unknown as typeof fetch;
		await configure("exa/lite", "brave");
		const { search, shutdown } = await register();
		process.env.EXA_API_KEY = "changed-after-load";
		await Promise.all([search(), search()]);
		await search();
		expect(keys).toEqual(["env-test-command", "env-test-command", "env-test-command"]);
		expect(await readFile(join(dir, "runs"), "utf8")).toBe("1");
		expect(process.env.EXA_API_KEY).toBe("changed-after-load");
		// Unselected Brave command must never run.
		expect(keys).toHaveLength(3);
		await shutdown();
		await expect(search()).rejects.toMatchObject({ code: "WEB_SEARCH_CANCELED" });
		expect(keys).toHaveLength(3);
	});

	it("uses only the named Exa key and never resolves or substitutes the default credential", async () => {
		await configure({ provider: "exa/lite", credential: "EXA_WORK_API_KEY" });
		process.env.EXA_API_KEY = "personal-key";
		const script = join(dir, "personal.cjs");
		await writeFile(script, 'require("node:fs").writeFileSync("resolved-personal", "1"); process.stdout.write("personal-key");');
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ EXA_API_KEY: `!${quote(process.execPath)} ${quote(script)}` }));
		const keys: (string | null)[] = [];
		globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
			keys.push(new Headers(init.headers).get("x-api-key"));
			expect(JSON.parse(String(init.body)).type).toBe("lite");
			return Response.json({ results: [{ url: "https://example.com/" }] });
		}) as unknown as typeof fetch;
		const missing = await register();
		await expect(missing.search()).rejects.toMatchObject({ code: "WEB_SEARCH_PROVIDER_UNAVAILABLE" });
		expect(keys).toEqual([]);
		process.env.EXA_WORK_API_KEY = "work-key";
		await (await register()).search();
		expect(keys).toEqual(["work-key"]);
		await expect(readFile(join(dir, "resolved-personal"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each([402, 429])("falls back from Parallel HTTP %i and respects Retry-After across products", async status => {
		await configure("parallel/fast", "parallel/basic", "exa/lite");
		process.env.PARALLEL_API_KEY = "test";
		process.env.EXA_API_KEY = "other";
		const calls: string[] = [];
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			const body = JSON.parse(String(init.body));
			calls.push(body.mode ?? body.type);
			if (String(url).includes("parallel.ai")) return new Response(null, {
				status, headers: { "retry-after": "120", "x-request-id": "rejected" },
			});
			return Response.json({ results: [{ url: "https://example.org/" }] });
		}) as unknown as typeof fetch;
		const { search } = await register();
		const first = await search();
		expect(first.details?.provider).toBe("exa");
		expect(first.details?.warnings).toContainEqual(expect.objectContaining({
			code: "provider-fallback", message: expect.stringContaining("rejected"),
		}));
		expect((await search()).details?.attemptedProviders).toEqual(["exa"]);
		expect(calls).toEqual(["fast", "lite", "lite"]);
	});

	it("advances from a budget rejection to a second explicit binding of the same product", async () => {
		await configure({ provider: "exa/lite", credential: "EXA_WORK_API_KEY" }, "exa/lite");
		process.env.EXA_WORK_API_KEY = "work";
		process.env.EXA_API_KEY = "personal";
		const keys: (string | null)[] = [];
		globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
			keys.push(new Headers(init.headers).get("x-api-key"));
			return keys.length === 1 ? new Response(null, { status: 402 })
				: Response.json({ results: [{ url: "https://example.com/" }] });
		}) as unknown as typeof fetch;
		await (await register()).search();
		expect(keys).toEqual(["work", "personal"]);
	});

	it("continues after credential-command failure only when another provider is listed", async () => {
		await mkdir(join(dir, "pi-search"));
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ EXA_API_KEY: "!exit 7" }));
		process.env.DEEPSEEK_API_KEY = "test-fallback-key";
		await configure("exa/auto", "deepseek");
		let calls = 0;
		globalThis.fetch = (async () => { calls++; return Response.json({ results: [{ url: "https://example.com/", snippet: "Evidence" }] }); }) as unknown as typeof fetch;
		const { tools } = await register();
		const response = await tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, {} as never);
		expect(response.details).toMatchObject({ provider: "deepseek", attemptedProviders: ["exa", "deepseek"] });
		expect(calls).toBe(1);
		await configure("exa/auto");
		await expect((await register()).search()).rejects.toMatchObject({ code: "WEB_SEARCH_AUTH", fallbackSafe: true });
		expect(calls).toBe(1);
	});

	it("dispatches an explicit Parallel Turbo route without upgrading it", async () => {
		await configure("parallel/turbo");
		process.env.PARALLEL_API_KEY = "test";
		globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
			expect(JSON.parse(String(init.body)).mode).toBe("turbo");
			return Response.json({ results: [{ url: "https://example.org/" }] });
		}) as unknown as typeof fetch;
		expect((await (await register()).search()).details?.provider).toBe("parallel");
	});

	it("batches related terms in one Parallel call without splitting fallback or losing filters", async () => {
		await configure("exa/lite", "parallel/fast", "native");
		process.env.PARALLEL_API_KEY = "test";
		process.env.EXA_API_KEY = "unused";
		const calls: string[] = [];
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			calls.push(String(url));
			expect(JSON.parse(String(init.body))).toMatchObject({
				mode: "fast", search_queries: ["rust async", "rust futures", "rust await"],
				objective: "Find the language reference",
				advanced_settings: { max_results: 2, source_policy: { include_domains: ["example.org"] } },
			});
			if (calls.length > 1) return new Response(null, { status: 429 });
			return Response.json({ search_id: "batch-1", results: [{ url: "https://example.org/" }] });
		}) as unknown as typeof fetch;
		const { tools } = await register();
		const search = (to?: string) => tools.get("web_search")!.execute("c", {
			query: [" rust async ", "rust futures", "rust await"], objective: "Find the language reference",
			domains: { include: ["example.org"] }, maxResults: 2, dateRange: to ? { to } : undefined,
		}, undefined, undefined, {} as never);
		const result = await search();
		expect(result.details).toMatchObject({ attemptedProviders: ["parallel"], product: "fast", batchSize: 3, latencyMs: expect.any(Number), requestId: "batch-1",
			query: "rust async | rust futures | rust await", results: [{ searchQuery: "rust async | rust futures | rust await" }] });
		expect(result.details?.appliedOptions).toContain("batch");
		expect(calls).toEqual(["https://api.parallel.ai/v1/search"]);
		await expect(search("2026-01-01")).rejects.toThrow(/retry with one query/);
		await expect(search()).rejects.toMatchObject({ code: "WEB_SEARCH_RATE_LIMIT" });
		expect(calls).toHaveLength(2);
	});

	it("keeps combined domain filters on Parallel Fast and enforces exclusions locally", async () => {
		await configure("parallel/fast", "exa/lite");
		process.env.PARALLEL_API_KEY = "test";
		process.env.EXA_API_KEY = "unused";
		const calls: string[] = [];
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			calls.push(String(url));
			expect(JSON.parse(String(init.body))).toMatchObject({
				mode: "fast", objective: expect.stringContaining("release notes"),
				advanced_settings: { source_policy: { include_domains: ["example.org"], exclude_domains: ["forum.example.org"] } },
			});
			return Response.json({ results: [{ url: "https://example.org/" }, { url: "https://forum.example.org/" }] });
		}) as unknown as typeof fetch;
		const { tools } = await register();
		const response = await tools.get("web_search")!.execute("c", {
			query: "version 2", objective: "Find release notes", mode: "fresh",
			domains: { include: ["example.org"], exclude: ["forum.example.org"] },
		}, undefined, undefined, {} as never);
		expect(calls).toEqual(["https://api.parallel.ai/v1/search"]);
		expect(response.details).toMatchObject({ attemptedProviders: ["parallel"], results: [{ url: "https://example.org/" }] });
	});

	it("preserves pure adapter preflight through lazy wrappers without resolving rejected providers' credentials", async () => {
		await mkdir(join(dir, "pi-search"));
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ PARALLEL_API_KEY: "!exit 7", DEEPSEEK_API_KEY: "!exit 7" }));
		process.env.EXA_API_KEY = "test-key";
		await configure("parallel/fast", "deepseek", "exa/auto");
		let calls = 0;
		globalThis.fetch = (async (url: unknown) => {
			expect(String(url)).toBe("https://api.exa.ai/search");
			calls++;
			return Response.json({ results: [{ url: "https://example.com/", title: "Evidence" }] });
		}) as unknown as typeof fetch;
		const { tools } = await register();
		const response = await tools.get("web_search")!.execute("call", { query: "q".repeat(129), dateRange: { to: "2026-01-01" } }, undefined, undefined, { modelRegistry: { getAvailable: () => [] } } as never);
		expect(response.details).toMatchObject({ provider: "exa", attemptedProviders: ["exa"] });
		expect(calls).toBe(1);
	});

	it("keeps Cloudflare routing, token, and gateway settings captured at load time", async () => {
		process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
		process.env.CLOUDFLARE_API_TOKEN = "test-token";
		process.env.PI_SEARCH_CLOUDFLARE_PROVIDER = "exa";
		process.env.PI_SEARCH_CLOUDFLARE_GATEWAY_ID = "test-gateway";
		process.env.PI_SEARCH_CLOUDFLARE_BYOK_ALIAS = "test-alias";
		const requests: { url: string; authorization: string | null; body: unknown }[] = [];
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			requests.push({ url: String(url), authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
			return Response.json({ items: [{ url: "https://example.com/", title: "Example" }] });
		}) as unknown as typeof fetch;
		await configure("cloudflare");
		const { search } = await register();
		for (const key of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "PI_SEARCH_CLOUDFLARE_PROVIDER", "PI_SEARCH_CLOUDFLARE_GATEWAY_ID", "PI_SEARCH_CLOUDFLARE_BYOK_ALIAS"]) process.env[key] = "changed";
		await search();
		expect(requests).toEqual([{
			url: "https://api.cloudflare.com/client/v4/accounts/test-account/ai/websearch/",
			authorization: "Bearer test-token",
			body: { query: "q", provider: "exa", limit: 8, options: { gateway: { id: "test-gateway" } }, byokAlias: "test-alias" },
		}]);
	});

	it("retains Brave quota observations across calls and resets them only on a new extension instance", async () => {
		process.env.BRAVE_API_KEY = "test-key";
		await configure("brave");
		let requests = 0;
		globalThis.fetch = (async () => {
			requests++;
			return Response.json({ web: { results: [{ url: "https://example.com/", title: "Example" }] } }, {
				headers: { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "60" },
			});
		}) as unknown as typeof fetch;
		const first = await register();
		await first.search();
		await expect(first.search()).rejects.toMatchObject({ code: "WEB_SEARCH_RATE_LIMIT" });
		expect(requests).toBe(1);
		await first.shutdown();
		const reloaded = await register();
		await reloaded.search();
		expect(requests).toBe(2);
	});

	it("honors a configured Codex override independently of chat and preserves resolved routing/auth", async () => {
		await configure("openai-codex");
		const models = [
			{ id: "search-model", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://catalog.invalid/backend-api/codex" },
			{ id: "pinned-model", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://catalog.invalid/backend-api/codex" },
		];
		const requests: { url: string; model: string; authorization: string | null }[] = [];
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			requests.push({ url: String(url), model: JSON.parse(String(init.body)).model, authorization: new Headers(init.headers).get("authorization") });
			return Response.json({ output: "A provider-generated answer: https://example.com/", results: [{ url: "https://example.com/", snippet: "Provider text" }] });
		}) as unknown as typeof fetch;
		const modelRegistry = {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "synthesized-must-not-win", baseUrl: "https://resolved.example/backend-api/codex", headers: { authorization: "Bearer explicit-test-token" } }),
		};
		const { tools } = await register();
		for (const active of [undefined, { ...models[1] }, { id: "local", provider: "local", api: "openai-completions", baseUrl: "https://local.invalid" }]) {
			const result = await tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, { model: active, modelRegistry } as never);
			expect(result.details).toMatchObject({ provider: "openai-codex", executionModel: "search-model", attemptedProviders: ["openai-codex"], results: [{ excerpt: "Provider text", excerptKind: "provider-text" }] });
			expect(result.details?.answer).toBeUndefined();
		}
		expect(requests).toEqual(Array.from({ length: 3 }, () => ({ url: "https://resolved.example/backend-api/codex/alpha/search", model: "search-model", authorization: "Bearer explicit-test-token" })));
	});

	it.each([true, false])("keeps Codex usage when usable results are present: %s", async hasSources => {
		const model = { id: "search-model", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.example/backend-api/codex" };
		const modelRegistry = { getAvailable: () => [model], getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-token" }) };
		globalThis.fetch = (async () => Response.json({
			id: "codex-response",
			output: "See turn0search1",
			results: hasSources ? [{ url: "https://outside.example/" }, { url: "https://iana.org/time-zones", ref_id: "turn0search1" }] : [],
			usage: { input_tokens: 7, output_tokens: 3 },
		})) as unknown as typeof fetch;
		const { tools } = await register();
		const result = await tools.get("web_search")!.execute("call", {
			query: "IANA time zones", domains: { include: ["iana.org"] }, maxResults: 1,
		}, undefined, undefined, { model, modelRegistry } as never);
		expect(result.usage).toMatchObject({ input: 7, output: 3, totalTokens: 10 });
		expect(result.usage?.cost.totalFromProvider).toBeUndefined();
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Usage: 7 input tokens; 3 output tokens");
		if (hasSources) {
			expect(result.details?.results.map(source => source.url)).toEqual(["https://iana.org/time-zones"]);
			expect(result.details?.answer).toBeUndefined();
		} else {
			expect(result.isError).toBe(true);
			expect(text).toContain('"requestId":"codex-response"');
		}
	});

	it("tracks active authentication per call instead of routing API GPT, Gemini, or Grok through a cached Codex login", async () => {
		const models = [
			{ id: "gpt-subscription", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://subscription.example/backend-api/codex" },
			{ id: "gpt-api", provider: "openai", api: "openai-responses", baseUrl: "https://api.example/v1" },
			{ id: "gemini-chat", provider: "google", api: "google-generative-ai", baseUrl: "https://google.example/v1beta" },
			{ id: "grok-chat", provider: "xai", api: "openai-responses", baseUrl: "https://xai.example/v1" },
			{ id: "gpt-5-pro", provider: "openai", api: "openai-responses", baseUrl: "https://api.example/v1" },
		];
		const urls: string[] = [];
		const authModels: string[] = [];
		const authIds: string[] = [];
		globalThis.fetch = (async (url: unknown) => { urls.push(String(url)); return new Response("rejected", { status: 401 }); }) as unknown as typeof fetch;
		const modelRegistry = {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
			getApiKeyAndHeaders: async (selected: typeof models[number]) => { authModels.push(selected.provider); authIds.push(selected.id); return { ok: true as const, apiKey: "test-token", baseUrl: selected.baseUrl }; },
		};
		const { tools } = await register();
		for (const active of models) {
			await expect(tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, { model: active, modelRegistry } as never)).rejects.toMatchObject({ code: "WEB_SEARCH_AUTH" });
		}
		expect(authModels).toEqual(models.map(model => model.provider));
		expect(authIds).toEqual(["gpt-subscription", "gpt-api", "gemini-chat", "grok-chat", "gpt-api"]);
		expect(urls).toEqual([
			"https://subscription.example/backend-api/codex/alpha/search", "https://api.example/v1/responses",
			"https://google.example/v1beta/models/gemini-chat:generateContent", "https://xai.example/v1/responses", "https://api.example/v1/responses",
		]);
		await expect(tools.get("web_search")!.execute("proxy", { query: "q" }, undefined, undefined, { model: { ...models[1], provider: "custom-proxy" }, modelRegistry } as never)).rejects.toMatchObject({ code: "WEB_SEARCH_PROVIDER_UNAVAILABLE" });
		expect(urls).toHaveLength(5);
	});

	it("routes active Meta search through the registry's resolved endpoint and bearer header", async () => {
		const model = { id: "llama-test", provider: "meta", api: "openai-responses", baseUrl: "https://catalog.invalid/v1" };
		const requests: unknown[] = [];
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			const body = JSON.parse(String(init.body));
			requests.push({ url: String(url), authorization: new Headers(init.headers).get("authorization"), model: body.model, tools: body.tools, include: body.include });
			return Response.json({ status: "completed", usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 }, output: [
				{ type: "web_search_call", status: "completed", results: [{ type: "text_result", url: "https://example.com/", snippet: "Retrieved text" }] },
			] });
		}) as unknown as typeof fetch;
		const modelRegistry = {
			getAvailable: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true as const, baseUrl: "https://resolved.example/meta/v1", headers: { authorization: "Bearer registry-token" } }),
		};
		const { tools } = await register();
		const result = await tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, { model, modelRegistry } as never);
		expect(requests).toEqual([{
			url: "https://resolved.example/meta/v1/responses", authorization: "Bearer registry-token", model: model.id,
			tools: [{ type: "web_search" }], include: ["web_search_call.results"],
		}]);
		expect(result.details).toMatchObject({ provider: "meta", executionModel: model.id, results: [{ url: "https://example.com/", excerpt: "Retrieved text", excerptKind: "provider-excerpt" }] });
		expect(result.usage).toMatchObject({ totalTokens: 5, cost: { total: 0 } });
		expect(result.usage?.cost.totalFromProvider).toBeUndefined();
	});

	it.each([0, 0.007])("reports Exa's billed total of %d USD to Pi", async (costUsd) => {
		process.env.EXA_API_KEY = "test-key";
		await configure("exa/auto");
		globalThis.fetch = (async () => Response.json({ costDollars: { total: costUsd }, results: [{ url: "https://example.com/" }] })) as unknown as typeof fetch;
		const result = await (await register()).search();
		expect(result.usage?.cost).toMatchObject({ total: costUsd, totalFromProvider: true });
	});

	it("skips xAI web search before auth when its domain limit cannot satisfy the request", async () => {
		process.env.EXA_API_KEY = "test-key";
		await configure("native", "exa/auto");
		const model = { id: "grok-chat", provider: "xai", api: "openai-responses", baseUrl: "https://xai.example/v1" };
		const domains = Array.from({ length: 6 }, (_, i) => `example${i}.com`);
		const modelRegistry = {
			getAvailable: () => [model],
			getApiKeyAndHeaders: async () => { throw new Error("Incompatible xAI backend must not resolve credentials"); },
		};
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			expect(String(url)).toBe("https://api.exa.ai/search");
			expect(JSON.parse(String(init.body)).includeDomains).toEqual(domains);
			return Response.json({ results: [{ url: "https://example0.com/" }] });
		}) as unknown as typeof fetch;
		const { tools } = await register();
		const search = tools.get("web_search")!;
		const args = { query: "q", domains: { include: domains } };
		const ctx = { model, modelRegistry } as never;
		const result = await search.execute("auto", args, undefined, undefined, ctx);
		expect(result.details).toMatchObject({ provider: "exa", attemptedProviders: ["exa"] });
		await configure("xai");
		const pinned = await register();
		await expect(pinned.tools.get("web_search")!.execute("pinned", args, undefined, undefined, ctx)).rejects.toThrow(/up to 5/);
	});

	it("keeps native Claude evidence and usage rather than falling back after a later hosted search error", async () => {
		process.env.EXA_API_KEY = "fallback-key";
		await configure("native", "exa/auto");
		const model = { id: "claude-chat", provider: "anthropic", api: "anthropic-messages", baseUrl: "https://catalog.invalid" };
		let calls = 0;
		globalThis.fetch = (async (url: unknown, init: RequestInit) => {
			calls++;
			expect(String(url)).toBe("https://resolved.example/v1/messages");
			expect(new Headers(init.headers).get("x-api-key")).toBe("test-key");
			expect(JSON.parse(String(init.body))).toMatchObject({ model: model.id, tools: [{ type: "web_search_20250305", max_uses: 10 }] });
			return Response.json({ content: [
				{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://example.com/", title: "Evidence" }] },
				{ type: "text", text: "Generated answer", citations: [{ type: "web_search_result_location", url: "https://example.com/", cited_text: "Excerpt" }] },
				{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
			], usage: { input_tokens: 7, output_tokens: 3, server_tool_use: { web_search_requests: 1 } } });
		}) as unknown as typeof fetch;
		const modelRegistry = {
			getAvailable: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true as const, baseUrl: "https://resolved.example", apiKey: "test-key" }),
		};
		const { tools } = await register();
		const result = await tools.get("web_search")!.execute("call", { query: "q", maxResults: 1 }, undefined, undefined, { model, modelRegistry } as never);
		expect(result.details).toMatchObject({ provider: "anthropic", executionModel: model.id, attemptedProviders: ["anthropic"], results: [{ url: "https://example.com/", excerpt: "Excerpt", excerptKind: "provider-excerpt" }] });
		expect(result.details?.answer).toBeUndefined();
		expect(result.details?.warnings).toContainEqual(expect.objectContaining({ code: "partial-results", message: expect.stringContaining("max_uses_exceeded") }));
		expect(result.usage?.totalTokens).toBe(10);
		expect(calls).toBe(1);
	});

	it("falls back from unsupported Anthropic subscription auth before making a native paid request", async () => {
		await configure("native", "brave");
		process.env.BRAVE_API_KEY = "test-key";
		const selected = { id: "claude-chat", provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
		const calls: string[] = [];
		globalThis.fetch = (async (url: unknown) => {
			calls.push(String(url));
			if (!String(url).startsWith("https://api.search.brave.com/")) throw new Error("Unsupported subscription must never dispatch Anthropic search");
			return Response.json({ web: { results: [{ url: "https://example.com/", title: "Evidence" }] } });
		}) as unknown as typeof fetch;
		const ctx = { model: selected, modelRegistry: { getAvailable: () => [selected], find: () => selected, getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "sk-ant-oat-test" }) } } as never;
		const { tools } = await register();
		const response = await tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, ctx);
		expect(response.details).toMatchObject({ provider: "brave", attemptedProviders: ["anthropic", "brave"] });
		expect(calls).toHaveLength(1);
	});

	it("reaches native after both direct credit refusals and checks balances anew without Retry-After", async () => {
		await configure("parallel/fast", "exa/lite", "native");
		process.env.PARALLEL_API_KEY = "test-parallel";
		process.env.EXA_API_KEY = "test-exa";
		const calls: string[] = [];
		globalThis.fetch = (async (url: unknown) => {
			calls.push(new URL(String(url)).hostname);
			if (calls.length <= 2) return new Response(null, { status: 402 });
			return Response.json({ results: [{ url: "https://example.com/", snippet: "Evidence" }] });
		}) as unknown as typeof fetch;
		const selected = { id: "search-model", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.example/backend-api/codex" };
		const ctx = { model: selected, modelRegistry: { getAvailable: () => [selected], find: () => selected, getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-token" }) } } as never;
		const { tools } = await register();
		const search = () => tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, ctx);
		expect((await search()).details?.attemptedProviders).toEqual(["parallel", "exa", "openai-codex"]);
		expect((await search()).details?.provider).toBe("parallel");
		expect(calls).toEqual(["api.parallel.ai", "api.exa.ai", "chatgpt.example", "api.parallel.ai"]);
	});

	it("stops after native auth failure by default and falls back only in configured order", async () => {
		process.env.EXA_API_KEY = "test-exa";
		const calls: string[] = [];
		globalThis.fetch = (async (url: unknown) => {
			calls.push(String(url));
			return String(url).includes("alpha/search")
				? new Response("rejected", { status: 401 })
				: Response.json({ results: [{ url: "https://example.com/", highlights: ["Search evidence"] }] });
		}) as unknown as typeof fetch;
		const selected = { id: "search-model", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.example/backend-api/codex" };
		const ctx = { model: selected, modelRegistry: { getAvailable: () => [selected], find: () => selected, getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-token" }) } } as never;
		const initial = await register();
		await expect(initial.tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, ctx)).rejects.toMatchObject({ code: "WEB_SEARCH_AUTH" });
		expect(calls).toHaveLength(1);
		await configure("native", "exa/auto");
		const configured = await register();
		const result = await configured.tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, ctx);
		expect(calls).toHaveLength(3);
		expect(result.details).toMatchObject({ provider: "exa", attemptedProviders: ["openai-codex", "exa"], results: [{ excerptKind: "provider-excerpt" }] });
		expect(result.details?.warnings).toContainEqual(expect.objectContaining({ code: "provider-fallback" }));
	});

	it("searches through Firecrawl without using cached paid credentials or forwarding authorization", async () => {
		await configure("firecrawl");
		process.env.BRAVE_API_KEY = "test-key";
		process.env.EXA_API_KEY = "test-key";
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			expect(String(url)).toBe("https://api.firecrawl.dev/v2/search");
			expect(new Headers(init?.headers).has("authorization")).toBe(false);
			expect(JSON.parse(String(init?.body))).toMatchObject({ query: "q", sources: [{ type: "web" }] });
			return Response.json({ success: true, data: { web: [{ url: "https://example.com/", title: "Example", description: "Evidence" }] } });
		}) as unknown as typeof fetch;
		const { tools } = await register();
		const result = await tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, { modelRegistry: { getAvailable: () => [] } } as never);
		expect(result.details).toMatchObject({ provider: "firecrawl", attemptedProviders: ["firecrawl"], results: [{ url: "https://example.com/", excerpt: "Evidence", excerptKind: "provider-excerpt" }] });
	});

	it("uses domain-filtered keyless search and falls back to listed Exa on quota refusal", async () => {
		await configure("firecrawl", "exa/auto");
		process.env.EXA_API_KEY = "test-key";
		process.env.BRAVE_API_KEY = "unused-key";
		let firecrawlCalls = 0;
		let exaCalls = 0;
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			if (String(url) === "https://api.firecrawl.dev/v2/search") {
				firecrawlCalls++;
				expect(JSON.parse(String(init?.body))).toMatchObject({ query: "q", includeDomains: ["example.com"] });
				if (firecrawlCalls === 1) return Response.json({ success: true, data: { web: [{ url: "https://example.com/", title: "Evidence" }, { url: "https://elsewhere.test/" }] } });
				return new Response("quota", { status: 402, headers: { "retry-after": "120" } });
			}
			expect(String(url)).toBe("https://api.exa.ai/search");
			exaCalls++;
			return Response.json({ results: [{ url: "https://example.com/", highlights: ["Evidence"] }] });
		}) as unknown as typeof fetch;
		const { tools } = await register();
		const search = tools.get("web_search")!;
		const ctx = { modelRegistry: { getAvailable: () => [] } } as never;
		const request = { query: "q", domains: { include: ["example.com"] } };
		const first = await search.execute("first", request, undefined, undefined, ctx);
		expect(first.details).toMatchObject({ provider: "firecrawl", results: [{ url: "https://example.com/" }] });
		expect(first.details?.results).toHaveLength(1);
		for (const call of ["quota", "cooldown"]) {
			const result = await search.execute(call, request, undefined, undefined, ctx);
			expect(result.details).toMatchObject({ provider: "exa", attemptedProviders: call === "quota" ? ["firecrawl", "exa"] : ["exa"] });
		}
		expect(firecrawlCalls).toBe(2);
		expect(exaCalls).toBe(2);
	});

	it("skips unavailable entries and never adds unlisted alternatives on quota refusal", async () => {
		process.env.EXA_API_KEY = "test-key";
		await configure("brave", "firecrawl");
		let calls = 0;
		globalThis.fetch = (async (url: unknown) => {
			calls++;
			expect(String(url)).toBe("https://api.firecrawl.dev/v2/search");
			return new Response("quota", { status: 402 });
		}) as unknown as typeof fetch;
		const { search } = await register();
		await expect(search()).rejects.toMatchObject({ code: "WEB_SEARCH_RATE_LIMIT" });
		expect(calls).toBe(1);
	});

	it("never infers web or X alternatives from credentials without an active model", async () => {
		process.env.EXA_API_KEY = "test-key";
		process.env.X_API_BEARER_TOKEN = "test-token";
		let calls = 0;
		globalThis.fetch = (async () => { calls++; return new Response(null, { status: 401 }); }) as unknown as typeof fetch;
		const { search, tools } = await register();
		await expect(search()).rejects.toMatchObject({ code: "WEB_SEARCH_PROVIDER_UNAVAILABLE" });
		const ctx = { modelRegistry: { getAvailable: () => [] } } as never;
		await expect(tools.get("web_search")!.execute("x", { query: "q", x: {} }, undefined, undefined, ctx)).rejects.toThrow();
		expect(calls).toBe(0);
	});

	it("registers unavailable providers and fails only when called", async () => {
		await configure("native", "exa/lite", "parallel/advanced", "parallel/basic", "x", "xai-x", "brave");
		const { search } = await register();
		await expect(search()).rejects.toMatchObject({ code: "WEB_SEARCH_PROVIDER_UNAVAILABLE" });
	});

	it("rejects legacy routing environment variables", async () => {
		for (const [name, value] of [["PI_SEARCH_ALLOW_METERED", "1"], ["PI_SEARCH_PROVIDER", "brave"], ["PI_SEARCH_FALLBACK_PROVIDERS", "firecrawl"], ["PI_SEARCH_MODEL", "openai/gpt-5"]]) {
			process.env[name] = value;
			await expect(register()).rejects.toThrow();
			delete process.env[name];
		}
	});

	it("rejects invalid lists and legacy search keys before registering tools", async () => {
		await mkdir(join(dir, "pi-search"));
		for (const search of [
			{ providers: [] }, { providers: "native" }, { providers: ["unknown"] },
			{ providers: ["exa"] }, { providers: ["parallel"] },
			{ primary: "brave" }, { executionModel: "openai/gpt-5" }, { fallbacks: ["brave"] }, { allowMetered: false },
		]) {
			await writeFile(join(dir, "pi-search", "config.json"), JSON.stringify({ search }));
			let registered = false;
			await expect(extension({ on() {}, registerCommand() {}, registerTool() { registered = true; } } as never)).rejects.toThrow();
			expect(registered).toBe(false);
		}
	});

	it("fails extension loading before registering tools on invalid user credentials", async () => {
		await mkdir(join(dir, "pi-search"));
		await writeFile(join(dir, "pi-search", "credentials.json"), '{"EXA_API_KEY":"literal-secret-canary"}');
		let registered = false;
		await expect(extension({ registerTool() { registered = true; } } as never)).rejects.toThrow("nonempty !<shell command>");
		expect(registered).toBe(false);
	});
});
