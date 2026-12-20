import { describe, expect, it } from "bun:test";
import type { Provider, ProviderContext, SearchRequest, SearchResponse } from "./contracts";
import { createSearchRouter } from "./router";
import { executeSearchPlan } from "./search";
import { createProviderError } from "./errors";
import { createDeepSeekProvider } from "./deepseek";
import { createParallelProvider } from "./parallel";
import { createCloudflareProvider } from "./cloudflare";

function provider(id: Provider["id"], capabilities: Provider["capabilities"] = {}, native = false): Provider {
	return { id, capabilities, profile: { auth: native ? "modelRegistry" : "direct", costModel: "unknown" },
		search: async () => ({ query: "q", results: [], provider: id, appliedOptions: [], warnings: [] }) };
}
function model(provider: string, api: string, id = "search-model") {
	return { provider, api, id, baseUrl: "https://example.test" };
}
const codexModel = model("openai-codex", "openai-codex-responses");
const openaiModel = model("openai", "openai-responses");
const googleModel = model("google", "google-generative-ai");
const xaiModel = model("xai", "openai-responses");
function context(active?: ReturnType<typeof model>, available = [codexModel, openaiModel, googleModel, xaiModel]): any {
	return { model: active, modelRegistry: { getAvailable: () => available } };
}
const codex = provider("openai-codex", { freshness: true, domainFilter: true }, true);
const openai = provider("openai", { freshness: true, domainFilter: true }, true);
const gemini = provider("gemini", { freshness: true }, true);
const xai = provider("xai", { domainFilter: true }, true);
const xaiX = provider("xai-x", { social: true, dateFilter: true, handleFilter: true, mediaUnderstanding: true }, true);
const exa = provider("exa", { semantic: true, domainFilter: true, dateFilter: true });
const deepseek = provider("deepseek", { domainFilter: true, dateFilter: true });
const brave = provider("brave", { domainFilter: true });
const guarded = (allowed: () => boolean): Provider => ({
	...brave,
	checkAvailability() {
		if (!allowed()) throw createProviderError({ provider: "brave", kind: "rateLimit", retryable: true, fallbackSafe: true, message: "quota" });
	},
});

describe("search backend policy", () => {
	it("matches the active provider and authentication before ordered approved alternatives", () => {
		const route = createSearchRouter({ providers: ["native", exa, brave], native: [codex, openai, gemini] });
		for (const [active, expected] of [[codexModel, "openai-codex"], [openaiModel, "openai"], [googleModel, "gemini"], [undefined, "exa"], [model("local", "openai-completions"), "exa"]] as const) {
			const result = route({ query: "q" }, context(active));
			expect(result.providers[0].id).toBe(expected);
			expect(result.providers.map(provider => provider.id)).toEqual([expected, ...["exa", "brave"].filter(id => id !== expected)]);
		}
	});
	it("resolves native in place, never admits unrelated logins or repeats an explicit backend", () => {
		const route = createSearchRouter({ providers: [exa, "native", codex], native: [codex, gemini] });
		expect(route({ query: "q" }, context(codexModel)).providers.map(p => p.id)).toEqual(["exa", "openai-codex"]);
		expect(route({ query: "q" }, context(googleModel)).providers.map(p => p.id)).toEqual(["exa", "gemini", "openai-codex"]);
		expect(() => createSearchRouter({ providers: ["native"], native: [codex] })({ query: "q" }, context())).toThrow(/search.providers/);
	});
	it("does not borrow the active chat execution model or lose registry services", async () => {
		let received: SearchRequest | undefined;
		let execution: ProviderContext | undefined;
		const adapter: Provider = { ...codex, search: async (request, _signal, ctx) => {
			received = request; execution = ctx;
			return { query: "q", results: [], provider: "openai-codex", appliedOptions: [], warnings: [] };
		} };
		const registry = { getApiKeyAndHeaders: async () => ({ ok: true as const, baseUrl: "https://route.example", headers: { authorization: null } }) };
		const route = createSearchRouter({ providers: ["native"], native: [adapter] });
		await route({ query: "q" }, context(codexModel)).providers[0].search({ query: "q" }, new AbortController().signal, { model: codexModel, modelRegistry: registry });
		expect(received?.executionModel).toBe(codexModel.id);
		expect(execution?.model).toBeUndefined();
		expect(execution?.modelRegistry).toBe(registry);
	});
	it("never lets unused fallback constraints, missing models, or exhausted quota block the primary", async () => {
		let dispatches = 0;
		const primary: Provider = { ...exa, search: async request => {
			dispatches++;
			return { query: request.query, provider: "exa", results: [{ url: "https://example.com/", provider: "exa", searchQuery: request.query }], warnings: [], appliedOptions: [] };
		} };
		for (const fallback of ["brave", "gemini"] as const) {
			const route = createSearchRouter({ providers: [primary, fallback === "brave" ? guarded(() => false) : gemini] });
			for (const request of [{ query: "q" }, { query: "q", dateRange: { from: "2026-01-01" } }]) {
				const ctx = context(undefined, []);
				expect((await executeSearchPlan(route(request, ctx), request)).provider).toBe("exa");
			}
		}
		expect(dispatches).toBe(4);
	});
	it("skips incapable fallback providers rather than dispatching requests with missing constraints", async () => {
		const primary: Provider = { ...exa, search: async () => { throw createProviderError({ provider: "exa", kind: "auth", fallbackSafe: true, message: "primary rejected", retryable: false }); } };
		const route = createSearchRouter({ providers: [primary, brave] });
		const request = { query: "q", dateRange: { from: "2026-01-01" } };
		await expect(executeSearchPlan(route(request, context()), request)).rejects.toMatchObject({ provider: "exa", message: expect.stringContaining("primary rejected") });
	});
	it("can select an eligible OpenAI model instead of an excluded active model", () => {
		const active = model("openai", "openai-responses", "gpt-5-pro");
		const route = createSearchRouter({ providers: ["native", exa], native: [openai] });
		expect(route({query:"q"}, context(active, [active])).providers[0].id).toBe("exa");
		expect(route({query:"q"}, context(active, [active, openaiModel])).providers[0].id).toBe("openai");
	});
	it("maps native X search only for social requests", () => {
		const route = createSearchRouter({ providers: ["native"], native: [xai, xaiX] });
		expect(route({ query: "q", scope: "x" }, context(xaiModel)).providers[0].id).toBe("xai-x");
		expect(route({ query: "q" }, context(xaiModel)).providers[0].id).toBe("xai");
	});
	it("enforces combined domain, handle, and media capabilities", () => {
		const limited = provider("anthropic", { domainFilter: true, combinedDomainFilters: false }, true);
		const models = [model("anthropic", "anthropic-messages")];
		const route = createSearchRouter({ providers: [limited, xaiX] });
		expect(() => route({ query: "q", domains: { include: ["a.com"], exclude: ["b.com"] } }, context(undefined, models))).toThrow(/domain filters/);
		expect(() => route({ query: "q", social: { includeHandles: ["one"], excludeHandles: ["two"] } }, context())).toThrow(/social\/X/);
		const supported = provider("x", { social: true, handleFilter: true, combinedHandleFilters: true });
		expect(createSearchRouter({ providers: [supported] })({ query: "q", social: { includeHandles: ["one"], excludeHandles: ["two"] } }, context()).providers[0].id).toBe("x");
		expect(() => createSearchRouter({ providers: [supported] })({ query: "q", social: { understandImages: true } }, context())).toThrow(/social\/X/);
	});
	it.each(["searchContextSize", "returnTokenBudget", "externalWebAccess", "userLocation", "searchContentTypes", "imageSettings"] as const)("does not drop %s", field => {
		const values = { searchContextSize: "low", returnTokenBudget: "default", externalWebAccess: false, userLocation: { type: "approximate", country: "US" }, searchContentTypes: ["image"], imageSettings: { caption: true } };
		const request = { query: "q", [field]: values[field], ...(field === "imageSettings" ? { searchContentTypes: ["image"] } : {}) } as SearchRequest;
		expect(() => createSearchRouter({ providers: [exa] })(request, context())).toThrow(/cannot satisfy/);
	});
	it("preflights real adapter limits that coarse capability flags cannot express", () => {
		const route = createSearchRouter({ providers: [
			createParallelProvider({ apiKey: "test" }), createDeepSeekProvider({ apiKey: "test" }),
			createCloudflareProvider({ upstream: "exa", accountId: "test", apiToken: "test" }), exa,
		] });
		const filtered = { query: "q".repeat(129), dateRange: { from: "2026-01-01", to: "2026-02-01" } };
		expect(route(filtered, context()).providers.map(p => p.id)).toEqual(["exa"]);
		expect(route({ query: "q".repeat(1025) }, context()).providers.map(p => p.id)).toEqual(["parallel", "exa"]);
	});
	it("normalizes empty filters before checking capability", () => {
		expect(createSearchRouter({ providers: [brave] })({ query: "q", social: { understandImages: false }, dateRange: {} }, context()).providers[0].id).toBe("brave");
	});
	it("rechecks Brave availability at dispatch", async () => {
		let allowed = true;
		const route = createSearchRouter({ providers: [guarded(() => allowed), exa] });
		const plan = route({query:"q"}, context());
		allowed = false;
		expect(route({query:"q"}, context()).providers[0].id).toBe("exa");
		await expect(executeSearchPlan(plan, {query:"q"})).resolves.toMatchObject({provider:"exa"});
	});
});
