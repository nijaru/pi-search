import { describe, expect, it } from "bun:test";
import { executeSearch } from "./search";
import { createParallelProvider, type ParallelAdapterOptions } from "./parallel";

const payload = {
	search_id: "search-1",
	results: [{ url: "https://example.com/page", title: "Example", publish_date: "2026-01-02", excerpts: ["First excerpt.", "Second excerpt."] }],
};

function response(body: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
	return new Response(JSON.stringify(body), { status, headers });
}

function provider(options: Partial<ParallelAdapterOptions> = {}) {
	return createParallelProvider({ apiKey: "parallel-test", endpoint: "https://parallel.test/v1/search", ...options });
}

describe("ParallelProvider", () => {
	it("counts distinct eligible sources and nonblank excerpts against the limits", async () => {
		const configured = provider({ fetchImpl: async () => response({ results: [
			{ url: "https://example.org/a" },
			{ url: "https://example.org/a", excerpts: ["", " ", "", "Evidence"] },
			{ url: "https://example.org/b" },
		] }) });
		const result = await executeSearch(configured, { query: "q", maxResults: 2 });
		expect(result.results).toMatchObject([{ excerpt: "Evidence" }, { url: "https://example.org/b" }]);
	});

	it("skips malformed entries without losing valid siblings", async () => {
		const configured = provider({ fetchImpl: async () => response({ ...payload, results: [null, [], 1, { url: "bad" }, ...payload.results] }) });
		const result = await configured.search({ query: "q", mode: "fresh" }, new AbortController().signal, {});
		expect(result.results).toMatchObject([{ url: "https://example.com/page", excerpt: "First excerpt.\nSecond excerpt.", excerptKind: "provider-excerpt" }]);
		expect(result.warnings.map((warning) => warning.code)).toEqual(["partial-results"]);
		for (const results of [[null, []], {}]) {
			await expect(provider({ fetchImpl: async () => response({ results }) }).search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({ kind: "malformed" });
		}
		expect((await provider({ fetchImpl: async () => response({ results: [] }) }).search({ query: "q" }, new AbortController().signal, {})).results).toEqual([]);
	});

	it("sends a keyword query and normalizes bounded excerpts", async () => {
		let seenBody: Record<string, unknown> | undefined;
		const result = await provider({ fetchImpl: async (_input, init) => {
			seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return response(payload);
		} }).search({ query: "latest TypeScript release", maxResults: 1 }, new AbortController().signal, {});
		expect(seenBody).not.toHaveProperty("objective");
		expect(seenBody).toMatchObject({ search_queries: ["latest TypeScript release"], mode: "fast", advanced_settings: { max_results: 1 } });
		expect(result).toMatchObject({ provider: "parallel", requestId: "search-1", appliedOptions: ["maxResults", "mode"] });
		expect(result.results[0]).toMatchObject({ url: "https://example.com/page", excerpt: "First excerpt.\nSecond excerpt.", excerptKind: "provider-excerpt" });
	});

	it("keeps the configured product regardless of ranking hints", async () => {
		for (const product of [undefined, "turbo", "fast", "basic", "advanced"] as const) {
			let seenBody: Record<string, unknown> | undefined;
			const configured = provider({ product, fetchImpl: async (_input, init) => {
				seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return response(payload);
			} });
			for (const mode of ["auto", "keyword", "fresh"] as const) {
				const result = await configured.search({ query: "q", mode, domains: { exclude: ["example.com"] } }, new AbortController().signal, {});
				expect(seenBody).toMatchObject({ mode: product ?? "fast", advanced_settings: { source_policy: { exclude_domains: ["example.com"] } } });
				expect(result.appliedOptions).toContain("mode");
				expect(result.warnings).toEqual([]);
				if (mode === "auto") expect(seenBody).not.toHaveProperty("objective");
				else expect(seenBody?.objective).toContain(mode === "fresh" ? "most recent" : "exact query terms");
			}
		}
	});

	it("maps supported domain and date constraints into source policy", async () => {
		let seenBody: Record<string, unknown> | undefined;
		const configured = provider({ fetchImpl: async (_input, init) => {
			seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return response(payload);
		} });
		const result = await configured.search({ query: "q", objective: "Find the release notes", domains: { include: ["example.com"], exclude: ["blog.example.com"] }, dateRange: { from: "2026-01-01" } }, new AbortController().signal, {});
		expect(seenBody).toMatchObject({ objective: "Find the release notes", advanced_settings: { max_results: 10, source_policy: { include_domains: ["example.com"], exclude_domains: ["blog.example.com"], after_date: "2026-01-01" } } });
		expect(result.appliedOptions).toEqual(["maxResults", "mode", "objective", "domains", "dateRange"]);
	});

	it("rejects unsupported upper date, and social constraints before network access", async () => {
		let calls = 0;
		const configured = provider({ fetchImpl: async () => { calls += 1; return response(payload); } });
		await expect(configured.search({ query: "q", dateRange: { from: "2026-01-01", to: "2026-01-02" } }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "parallel", kind: "unsupported" });
		await expect(configured.search({ query: "q", social: { includeHandles: ["parallel"] } }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "parallel", kind: "unsupported" });
		await expect(configured.search({ query: "q", dateRange: { from: "2026-01-02T23:59:00-08:00" } }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "parallel", kind: "unsupported" });
		expect(calls).toBe(0);
	});

	it("does not report success when every result URL is malformed", async () => {
		const malformed = provider({ fetchImpl: async () => response({ search_id: "bad", results: [{ url: "not-a-url" }] }) });
		await expect(malformed.search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "parallel", kind: "malformed" });
	});

	it("requires an explicit API key", async () => {
		const missing = createParallelProvider({ endpoint: "https://parallel.test/v1/search", fetchImpl: async () => response(payload) });
		await expect(missing.search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "parallel", kind: "auth" });
	});
});
