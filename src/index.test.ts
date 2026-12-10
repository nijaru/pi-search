import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "./index";
import type { WebSearchTool } from "./search-tool";

const envNames = [
	"PI_CODING_AGENT_DIR", "BRAVE_API_KEY", "EXA_API_KEY", "DEEPSEEK_API_KEY", "PARALLEL_API_KEY",
	"X_API_BEARER_TOKEN", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PI_SEARCH_CLOUDFLARE_PROVIDER",
	"PI_SEARCH_ALLOW_METERED", "PI_SEARCH_PREFER_FREE", "PI_SEARCH_BRAVE_FREE_ONLY",
	"PI_SEARCH_CLOUDFLARE_GATEWAY_ID", "PI_SEARCH_CLOUDFLARE_BYOK_ALIAS",
	"PI_SEARCH_PROVIDER", "PI_SEARCH_MODEL", "PI_SEARCH_FALLBACK_PROVIDERS",
] as const;

const shutdowns: (() => Promise<void>)[] = [];
const quote = (value: string) => process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;

async function register() {
	const names: string[] = [];
	const commands: string[] = [];
	const enums: string[][] = [];
	const tools = new Map<string, WebSearchTool>();
	let shutdown = async () => {};
	let xCommand: (args: string, ctx: never) => Promise<void>;
	await extension({
		on(name: string, handler: () => Promise<void>) { if (name === "session_shutdown") shutdown = handler; },
		registerCommand(name: string, options: { handler: typeof xCommand }) { commands.push(name); xCommand = options.handler; },
		registerTool(tool: WebSearchTool) {
			names.push(tool.name);
			tools.set(tool.name, tool);
			if (tool.name !== "web_fetch") enums.push(tool.parameters.properties.advanced.properties.provider.enum);
		},
	} as never);
	shutdowns.push(shutdown);
	const search = (provider: string, signal?: AbortSignal) => tools.get("web_search")!.execute("test-call", { query: "q", advanced: { provider } } as never, signal, undefined, { modelRegistry: { getAvailable: () => [] } } as never);
	return { names, commands, enums, tools, search, shutdown, xCommand: xCommand! };
}

describe("extension registration", () => {
	let dir: string;
	let previous: (string | undefined)[];
	let previousFetch: typeof fetch;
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

	it("registers only search and fetch", async () => {
		const { names, commands } = await register();
		expect(names).toEqual(["web_search", "web_fetch"]);
		expect(commands).toEqual(["search-x"]);
	});

	it("exposes Cloudflare only with credentials and an explicit valid upstream", async () => {
		process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
		process.env.CLOUDFLARE_API_TOKEN = "test-token";
		for (const upstream of ["", "invalid", "exa"]) {
			process.env.PI_SEARCH_CLOUDFLARE_PROVIDER = upstream;
			const { enums } = await register();
			expect(enums).toHaveLength(1);
			for (const values of enums) expect(values.includes("cloudflare")).toBe(upstream === "exa");
		}
	});

	it("exposes DeepSeek only when its env key is nonempty after trimming", async () => {
		for (const value of [undefined, "   ", "test-key"] as const) {
			if (value === undefined) delete process.env.DEEPSEEK_API_KEY;
			else process.env.DEEPSEEK_API_KEY = value;
			const { enums } = await register();
			expect(enums).toHaveLength(1);
			for (const values of enums) expect(values.includes("deepseek")).toBe(value === "test-key");
		}
	});

	it("exposes command-only direct providers in the search schema without bypassing enable gates or mutating env", async () => {
		await mkdir(join(dir, "pi-search"));
		const script = join(dir, "credential.cjs");
		await writeFile(script, 'process.stdout.write("test-key\\n");');
		const command = `!${quote(process.execPath)} ${quote(script)}`;
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify(Object.fromEntries([
			"BRAVE_API_KEY", "EXA_API_KEY", "DEEPSEEK_API_KEY", "PARALLEL_API_KEY", "X_API_BEARER_TOKEN", "CLOUDFLARE_API_TOKEN",
		].map((name) => [name, command]))));
		for (const enabled of [false, true]) {
			process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
			process.env.PI_SEARCH_CLOUDFLARE_PROVIDER = enabled ? "exa" : "";
			const { enums } = await register();
			expect(enums).toHaveLength(1);
			for (const values of enums) {
				for (const provider of ["brave", "exa", "deepseek", "parallel", "x"]) expect(values).toContain(provider);
				expect(values.includes("cloudflare")).toBe(enabled);
				expect(values).not.toContain("brave-answers");
				expect(values).not.toContain("parallel-responses");
			}
			for (const name of ["BRAVE_API_KEY", "EXA_API_KEY", "DEEPSEEK_API_KEY", "PARALLEL_API_KEY", "X_API_BEARER_TOKEN", "CLOUDFLARE_API_TOKEN"]) {
				expect(process.env[name]).toBeUndefined();
			}
		}
	});

	it("advertises configured commands without executing them during registration or X status", async () => {
		await mkdir(join(dir, "pi-search"));
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ EXA_API_KEY: "!exit 7" }));
		const { enums, xCommand, shutdown } = await register();
		for (const values of enums) expect(values).toContain("exa");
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
		const { search, shutdown } = await register();
		process.env.EXA_API_KEY = "changed-after-load";
		await Promise.all([search("exa"), search("exa")]);
		await search("exa");
		expect(keys).toEqual(["env-test-command", "env-test-command", "env-test-command"]);
		expect(await readFile(join(dir, "runs"), "utf8")).toBe("1");
		expect(process.env.EXA_API_KEY).toBe("changed-after-load");
		await expect(search("brave")).rejects.toMatchObject({ code: "WEB_SEARCH_AUTH", fallbackSafe: true });
		expect(keys).toHaveLength(3);
		await shutdown();
		await expect(search("exa")).rejects.toMatchObject({ code: "WEB_SEARCH_CANCELED" });
		expect(keys).toHaveLength(3);
	});

	it("permits a named fallback after pre-dispatch credential-command failure without weakening explicit selection", async () => {
		await mkdir(join(dir, "pi-search"));
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ EXA_API_KEY: "!exit 7" }));
		process.env.DEEPSEEK_API_KEY = "test-fallback-key";
		process.env.PI_SEARCH_PROVIDER = "exa";
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "deepseek";
		let calls = 0;
		globalThis.fetch = (async () => { calls++; return Response.json({ results: [{ url: "https://example.com/", snippet: "Evidence" }] }); }) as unknown as typeof fetch;
		const { tools, search } = await register();
		const response = await tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, {} as never);
		expect(response.details).toMatchObject({ provider: "deepseek", attemptedProviders: ["exa", "deepseek"] });
		expect(calls).toBe(1);
		await expect(search("exa")).rejects.toMatchObject({ code: "WEB_SEARCH_AUTH", fallbackSafe: true });
		expect(calls).toBe(1);
	});

	it("preserves pure adapter preflight through lazy wrappers without resolving rejected providers' credentials", async () => {
		await mkdir(join(dir, "pi-search"));
		await writeFile(join(dir, "pi-search", "credentials.json"), JSON.stringify({ PARALLEL_API_KEY: "!exit 7", DEEPSEEK_API_KEY: "!exit 7" }));
		process.env.EXA_API_KEY = "test-key";
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "parallel,deepseek,exa";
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
		const { search } = await register();
		for (const key of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "PI_SEARCH_CLOUDFLARE_PROVIDER", "PI_SEARCH_CLOUDFLARE_GATEWAY_ID", "PI_SEARCH_CLOUDFLARE_BYOK_ALIAS"]) process.env[key] = "changed";
		await search("cloudflare");
		expect(requests).toEqual([{
			url: "https://api.cloudflare.com/client/v4/accounts/test-account/ai/websearch/",
			authorization: "Bearer test-token",
			body: { query: "q", provider: "exa", limit: 10, options: { gateway: { id: "test-gateway" } }, byokAlias: "test-alias" },
		}]);
	});

	it("retains Brave quota observations across calls and resets them only on a new extension instance", async () => {
		process.env.BRAVE_API_KEY = "test-key";
		let requests = 0;
		globalThis.fetch = (async () => {
			requests++;
			return Response.json({ web: { results: [{ url: "https://example.com/", title: "Example" }] } }, {
				headers: { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "60" },
			});
		}) as unknown as typeof fetch;
		const first = await register();
		await first.search("brave");
		await expect(first.search("brave")).rejects.toMatchObject({ code: "WEB_SEARCH_RATE_LIMIT" });
		expect(requests).toBe(1);
		await first.shutdown();
		const reloaded = await register();
		await reloaded.search("brave");
		expect(requests).toBe(2);
	});

	it("honors a configured Codex override independently of chat and preserves resolved routing/auth", async () => {
		process.env.PI_SEARCH_PROVIDER = "openai-codex";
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
		process.env.PI_SEARCH_PROVIDER = "openai-codex";
		process.env.PI_SEARCH_MODEL = "pinned-model";
		const pinned = await register();
		await pinned.tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, { modelRegistry } as never);
		expect(requests.at(-1)?.model).toBe("pinned-model");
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
			query: "IANA time zones", domains: { include: ["iana.org"] }, maxResults: 1, advanced: { answerMode: "auto" },
		}, undefined, undefined, { model, modelRegistry } as never);
		expect(result.usage).toMatchObject({ input: 7, output: 3, totalTokens: 10 });
		expect(result.usage?.cost.totalFromProvider).toBeUndefined();
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Usage: 7 input tokens; 3 output tokens");
		if (hasSources) {
			expect(result.details?.results.map(source => source.url)).toEqual(["https://iana.org/time-zones"]);
			expect(result.details?.answer?.citations).toMatchObject([{ url: "https://iana.org/time-zones" }]);
		} else {
			expect(result.isError).toBe(true);
			expect(text).toContain('"requestId":"codex-response"');
		}
	});

	it("tracks active authentication per call instead of routing API GPT, Gemini, or Grok through a cached Codex login", async () => {
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "";
		const models = [
			{ id: "gpt-subscription", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://subscription.example/backend-api/codex" },
			{ id: "gpt-api", provider: "openai", api: "openai-responses", baseUrl: "https://api.example/v1" },
			{ id: "gemini-chat", provider: "google", api: "google-generative-ai", baseUrl: "https://google.example/v1beta" },
			{ id: "grok-chat", provider: "xai", api: "openai-responses", baseUrl: "https://xai.example/v1" },
			{ id: "gpt-5-pro", provider: "openai", api: "openai-responses", baseUrl: "https://api.example/v1" },
		];
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "";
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
		const userLocation = { type: "approximate" as const, country: "GB" };
		const result = await tools.get("web_search")!.execute("call", { query: "q", userLocation, advanced: { searchContextSize: "low" } }, undefined, undefined, { model, modelRegistry } as never);
		expect(requests).toEqual([{
			url: "https://resolved.example/meta/v1/responses", authorization: "Bearer registry-token", model: model.id,
			tools: [{ type: "web_search", search_context_size: "low", user_location: userLocation }], include: ["web_search_call.results"],
		}]);
		expect(result.details).toMatchObject({ provider: "meta", executionModel: model.id, results: [{ url: "https://example.com/", excerpt: "Retrieved text", excerptKind: "provider-excerpt" }] });
		expect(result.details?.appliedOptions).toEqual(expect.arrayContaining(["searchContextSize", "userLocation"]));
		expect(result.usage).toMatchObject({ totalTokens: 5, cost: { total: 0 } });
		expect(result.usage?.cost.totalFromProvider).toBeUndefined();
	});

	it.each([0, 0.007])("reports Exa's billed total of %d USD to Pi", async (costUsd) => {
		process.env.EXA_API_KEY = "test-key";
		globalThis.fetch = (async () => Response.json({ costDollars: { total: costUsd }, results: [{ url: "https://example.com/" }] })) as unknown as typeof fetch;
		const result = await (await register()).search("exa");
		expect(result.usage?.cost).toMatchObject({ total: costUsd, totalFromProvider: true });
	});

	it("skips xAI web search before auth when its domain limit cannot satisfy the request", async () => {
		process.env.EXA_API_KEY = "test-key";
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "exa";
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
		await expect(search.execute("native", { ...args, advanced: { provider: "native" } }, undefined, undefined, ctx)).rejects.toThrow(/up to 5/);
	});

	it("keeps native Claude evidence and usage rather than falling back after a later hosted search error", async () => {
		process.env.EXA_API_KEY = "fallback-key";
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "exa";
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
		const result = await tools.get("web_search")!.execute("call", { query: "q", maxResults: 1, advanced: { answerMode: "auto" } }, undefined, undefined, { model, modelRegistry } as never);
		expect(result.details).toMatchObject({ provider: "anthropic", executionModel: model.id, attemptedProviders: ["anthropic"], results: [{ url: "https://example.com/", excerpt: "Excerpt", excerptKind: "provider-excerpt" }] });
		expect(result.details?.answer).toBeUndefined();
		expect(result.details?.warnings).toContainEqual(expect.objectContaining({ code: "partial-results", message: expect.stringContaining("max_uses_exceeded") }));
		expect(result.usage?.totalTokens).toBe(10);
		expect(calls).toBe(1);
	});

	it("falls back from unsupported Anthropic subscription auth before making a native paid request", async () => {
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "brave";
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

	it("keeps automatic fallback within spending permission and honors an explicit ordered allowlist", async () => {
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
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "";
		const initial = await register();
		await expect(initial.tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, ctx)).rejects.toMatchObject({ code: "WEB_SEARCH_AUTH" });
		expect(calls).toHaveLength(1);
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "exa";
		const configured = await register();
		const result = await configured.tools.get("web_search")!.execute("call", { query: "q" }, undefined, undefined, ctx);
		expect(calls).toHaveLength(3);
		expect(result.details).toMatchObject({ provider: "exa", attemptedProviders: ["openai-codex", "exa"], results: [{ excerptKind: "provider-excerpt" }] });
		expect(result.details?.warnings).toContainEqual(expect.objectContaining({ code: "provider-fallback" }));
	});

	it("searches with no credentials through Firecrawl and does not forward authorization", async () => {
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

	it("uses domain-filtered keyless search and moves on from an explicit quota refusal without retrying", async () => {
		process.env.EXA_API_KEY = "test-key";
		process.env.PI_SEARCH_FALLBACK_PROVIDERS = "firecrawl,exa";
		let firecrawlCalls = 0;
		let exaCalls = 0;
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			if (String(url) === "https://api.firecrawl.dev/v2/search") {
				firecrawlCalls++;
				expect(JSON.parse(String(init?.body))).toMatchObject({ query: "q", includeDomains: ["example.com"] });
				if (firecrawlCalls === 1) return Response.json({ success: true, data: { web: [{ url: "https://example.com/", title: "Evidence" }, { url: "https://elsewhere.test/" }] } });
				return new Response("quota", { status: 402, headers: { "retry-after": "120" } });
			}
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
			expect(result.details).toMatchObject({ provider: "exa", attemptedProviders: ["firecrawl", "exa"] });
		}
		expect(firecrawlCalls).toBe(2);
		expect(exaCalls).toBe(2);
	});

	it("rejects invalid or unavailable installation preferences before registering tools", async () => {
		for (const [name, value] of [["PI_SEARCH_PROVIDER", "unknown"], ["PI_SEARCH_PROVIDER", "exa"], ["PI_SEARCH_FALLBACK_PROVIDERS", "unknown"], ["PI_SEARCH_MODEL", "unqualified"]]) {
			process.env[name] = value;
			let registered = false;
			await expect(extension({ registerTool() { registered = true; } } as never)).rejects.toThrow();
			expect(registered).toBe(false);
			delete process.env[name];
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
