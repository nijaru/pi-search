import { expect, test } from "bun:test";
import { Check } from "typebox/value";
import type { Provider, SearchRequest } from "./contracts";
import { createWebSearchTool, WebSearchParameters } from "./search-tool";

function evidenceProvider(search: Provider["search"]): Provider {
	return { id: "openai", profile: { auth: "none", costModel: "unknown" }, capabilities: {}, search };
}
const result = (request: SearchRequest) => ({
	query: request.query, provider: "openai" as const, appliedOptions: [], warnings: [],
	results: [{ url: "https://example.com/", provider: "openai" as const, searchQuery: request.query }],
	answer: { text: "Generated answer", contentTrust: "untrusted" as const, provider: "openai" as const, citations: [{ url: "https://example.com/" }] },
});

test("search schema exposes only task-level controls", () => {
	expect(Object.keys(WebSearchParameters.properties)).toEqual(["query", "objective", "maxResults", "domains", "dateRange", "mode", "x"]);
	expect(Check(WebSearchParameters, { query: "q" })).toBe(true);
	expect(Check(WebSearchParameters, { query: "q", mode: "fresh", x: {} })).toBe(true);
	for (const legacy of [{ provider: "openai" }, { executionModel: "model" }, { fetch: {} }, { advanced: { provider: "exa" } }, { answerMode: "auto" }, { x: { provider: "xai" } }]) {
		expect(Check(WebSearchParameters, { query: "q", ...legacy })).toBe(false);
	}
});

test("advertise arrays only when a route can rank a batch", () => {
	const provider = evidenceProvider(async request => result(request));
	const batchTool = createWebSearchTool({ ...provider, capabilities: { batch: true } });
	expect(Check(batchTool.parameters, { query: ["a", "b"] })).toBe(true);
	for (const supportsBatch of [false, true]) {
		const tool = createWebSearchTool(provider, { supportsBatch });
		expect(Check(tool.parameters, { query: "a" })).toBe(true);
		expect(Check(tool.parameters, { query: ["a", "b"] })).toBe(supportsBatch);
		expect(JSON.stringify(tool.parameters).includes("batch")).toBe(supportsBatch);
	}
});

test("batch input is bounded and never flattened into a single-query provider", async () => {
	expect(Check(WebSearchParameters, { query: ["a", "b", "c"] })).toBe(true);
	for (const query of [[], ["a", "b", "c", "d"], ["a", "a"], ["a", 42]]) {
		expect(Check(WebSearchParameters, { query })).toBe(false);
	}
	const seen: string[] = [];
	const tool = createWebSearchTool(evidenceProvider(async request => {
		seen.push(request.query);
		return result(request);
	}));
	const search = (query: unknown) => tool.execute("c", { query } as never, undefined, undefined, {} as never);
	for (const query of [[], ["a", "b", "c", "d"], ["a", " a "], ["a", " "], ["a", null], ["a", "b".repeat(2000)]]) {
		await expect(search(query)).rejects.toMatchObject({ code: "WEB_SEARCH_INVALID_REQUEST" });
	}
	await expect(search(["a", "b"])).rejects.toThrow(/single query/);
	await search([" only "]);
	expect(seen).toEqual(["only"]);
});

test("validates the ranking goal, drops duplicate text and reports unsupported objectives", async () => {
	const seen: (string | undefined)[] = [];
	const tool = createWebSearchTool(evidenceProvider(async request => {
		seen.push(request.objective);
		return result(request);
	}));
	for (const objective of ["   ", "x".repeat(2001), 1, null]) {
		await expect(tool.execute("c", { query: "q", objective } as never, undefined, undefined, {} as never))
			.rejects.toMatchObject({ code: "WEB_SEARCH_INVALID_REQUEST" });
	}
	const search = (objective: string) => tool.execute("c", { query: "q", objective }, undefined, undefined, {} as never);
	const response = await search("  Find documentation ");
	expect(response.details?.warnings).toContainEqual(expect.objectContaining({ option: "objective" }));
	await search(" q ");
	expect(seen).toEqual(["Find documentation", undefined]);
});

test("forwards task controls and preserves explicit empty X scope", async () => {
	let received: SearchRequest | undefined;
	const tool = createWebSearchTool(evidenceProvider(async request => { received = request; return result(request); }));
	await tool.execute("call", { query: "q", mode: "keyword", x: { includeHandles: ["example"], understandImages: true }, dateRange: { from: "2026-01-01" } }, undefined, undefined, {} as never);
	expect(received).toMatchObject({ query: "q", maxResults: 8, mode: "keyword", scope: "x", social: { includeHandles: ["example"], understandImages: true }, dateRange: { from: "2026-01-01" }, answerMode: "evidence" });
	await tool.execute("call", { query: "q", x: {} }, undefined, undefined, {} as never);
	expect(received).toMatchObject({ scope: "x", social: {} });
});

test("search suppresses provider answers and defaults to eight results", async () => {
	const modes: (string | undefined)[] = [];
	const tool = createWebSearchTool(evidenceProvider(async request => {
		modes.push(request.answerMode);
		return { ...result(request), results: Array.from({ length: 20 }, (_, index) => ({ url: `https://example.com/${index}`, provider: "openai", searchQuery: request.query })) };
	}));
	const ordinary = await tool.execute("call", { query: "q" }, undefined, undefined, {} as never);
	expect(ordinary.details?.answer).toBeUndefined();
	expect(ordinary.details?.results).toHaveLength(8);
	expect(ordinary.content[0]).not.toMatchObject({ text: expect.stringContaining("Generated answer") });
	expect(modes).toEqual(["evidence"]);
});

test("search output preserves and labels all excerpt provenance kinds", async () => {
	const kinds = ["provider-excerpt", "provider-summary", "provider-text"] as const;
	const tool = createWebSearchTool(evidenceProvider(async request => ({ ...result(request), results: kinds.map((excerptKind, i) => ({ url: `https://example.com/${i}`, provider: "openai", searchQuery: request.query, excerpt: "Untrusted text", excerptKind })) })));
	const response = await tool.execute("call", { query: "q" }, undefined, undefined, {} as never);
	expect(response.details?.results.map(source => source.excerptKind)).toEqual([...kinds]);
	const content = response.content[0];
	if (content.type !== "text") throw new Error("Expected text evidence");
	for (const label of ["Provider excerpt (not page-verified)", "Provider summary:", "Provider text (origin unspecified)"]) expect(content.text).toContain(label);
});

test("unknown and removed controls fail before search dispatch", async () => {
	let dispatches = 0;
	const tool = createWebSearchTool(evidenceProvider(async request => { dispatches++; return result(request); }));
	for (const extra of [{ fetch: {} }, { advanced: { provider: "exa" } }, { x: { bad: true } }, { domains: { unknown: true } }, { dateRange: { bogus: true } }]) {
		await expect(tool.execute("call", { query: "q", ...extra } as never, undefined, undefined, {} as never)).rejects.toMatchObject({ code: "WEB_SEARCH_INVALID_REQUEST" });
	}
	expect(dispatches).toBe(0);
});
