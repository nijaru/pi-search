import { describe, expect, it } from "bun:test";
import { executeSearchPlan } from "./search";
import { createExaProvider, type ExaAdapterOptions } from "./exa";

const payload = {
	requestId: "exa-1",
	results: [{ id: "result-1", url: "https://example.com/page", title: "Example", publishedDate: "2026-01-02T00:00:00Z", highlights: ["A useful excerpt."] }],
	costDollars: { total: 0.007 },
};

function response(body: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
	return new Response(JSON.stringify(body), { status, headers });
}

function provider(options: Partial<ExaAdapterOptions> = {}) {
	return createExaProvider({ apiKey: "exa-test", endpoint: "https://exa.test/search", ...options });
}

describe("ExaProvider", () => {
	it("requests semantic evidence with domain filters and reports provider cost", async () => {
		let seenBody: Record<string, unknown> | undefined;
		const configured = provider({ fetchImpl: async (_input, init) => {
			seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return response(payload, 200, { "content-type": "application/json", "x-request-id": "exa-header", "x-ratelimit-limit": "10", "x-ratelimit-remaining": "7", "x-ratelimit-reset": "60" });
		} });
		const result = await configured.search({ query: "latest TypeScript release", maxResults: 1, domains: { include: ["example.com"] }, dateRange: { from: "2026-01-01", to: "2026-01-02" } }, new AbortController().signal, {});
		expect(seenBody).toMatchObject({ type: "lite", query: "latest TypeScript release", numResults: 1, includeDomains: ["example.com"], startPublishedDate: "2026-01-01T00:00:00.000Z", endPublishedDate: "2026-01-02T23:59:59.999Z", contents: { highlights: true } });
		expect(result).toMatchObject({ provider: "exa", requestId: "exa-header", usage: { costUsd: 0.007, rateLimits: { windows: [{ limit: 10, remaining: 7, resetAfterMs: 60_000 }] } }, appliedOptions: ["maxResults", "mode", "domains", "dateRange"] });
		expect(result.results[0]).toMatchObject({ url: "https://example.com/page", excerpt: "A useful excerpt.", excerptKind: "provider-excerpt", sourceId: "result-1" });
	});

	it("combines ranking hints with the objective without changing products or dates", async () => {
		for (const product of [undefined, "lite", "auto"] as const) {
			let body: unknown;
			const configured = provider({ product, fetchImpl: async (_, init) => {
				body = JSON.parse(String(init?.body));
				return response(payload);
			} });
			for (const mode of ["keyword", "fresh"] as const) {
				const request = { query: "q", mode, objective: "Find primary sources", domains: { exclude: ["example.org"] }, dateRange: { from: "2026-01-01" } };
				const result = await configured.search(request, new AbortController().signal, {});
				expect(body).toEqual(configured.validateRequest(request).body);
				expect(body).toMatchObject({ type: product ?? "lite", excludeDomains: ["example.org"], startPublishedDate: "2026-01-01T00:00:00.000Z" });
				expect(body).toMatchObject({ objective: expect.stringContaining("Find primary sources") });
				expect(body).toMatchObject({ objective: expect.stringContaining(mode === "fresh" ? "most recent" : "exact query terms") });
				expect(result.appliedOptions).toEqual(["maxResults", "mode", "objective", "domains", "dateRange"]);
				expect(result.warnings).toEqual([]);
			}
		}
	});

	it("marks only an unbilled Exa 402 safe for fallback", async () => {
		const refused = provider({ fetchImpl: async () => response({}, 402, { "x-request-id": "exa-402", "retry-after": "3" }) });
		await expect(refused.search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({
			provider: "exa", kind: "rateLimit", status: 402, fallbackSafe: true, retryable: false, requestId: "exa-402", retryAfterMs: 3000,
		});
	});

	it.each([402, 429, 200])("preserves reported usage without fallback on HTTP %i with no usable results", async status => {
		const failed = provider({ fetchImpl: async () => response({ results: null, costDollars: { total: 0.004 } }, status) });
		let calls = 0;
		const next = provider({ fetchImpl: async () => { calls++; return response(payload); } });
		await expect(executeSearchPlan({ providers: [failed, next] }, { query: "q" }))
			.rejects.toMatchObject({ usage: { costUsd: 0.004 }, fallbackSafe: false });
		expect(calls).toBe(0);
	});

	it("stops when a refusal body cannot be checked for usage", async () => {
		const failed = provider({ fetchImpl: async () => new Response('{"costDollars":', { status: 402 }) });
		await expect(failed.search({ query: "q" }, new AbortController().signal, {}))
			.rejects.toMatchObject({ status: 402, kind: "malformed", fallbackSafe: false });
	});

	it("rejects unsupported social constraints before network access", async () => {
		expect(() => createExaProvider({}).validateRequest({ query: "q", social: { includeHandles: ["xai"] } })).toThrow(/social/);
		let calls = 0;
		const configured = provider({ fetchImpl: async () => { calls += 1; return response(payload); } });
		await expect(configured.search({ query: "q", social: { includeHandles: ["xai"] } }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "exa", kind: "unsupported" });
		expect(calls).toBe(0);
	});

	it("keeps valid results when another result is malformed", async () => {
		const result = await provider({ fetchImpl: async () => response({ results: [null, { url: "not-a-url" }, { url: "https://example.com/valid", text: "Fallback page text." }] }) }).search(
			{ query: "q" },
			new AbortController().signal,
			{},
		);
		expect(result.results).toHaveLength(1);
		expect(result.results[0]).toMatchObject({ url: "https://example.com/valid", excerpt: "Fallback page text.", excerptKind: "provider-excerpt" });
		expect(result.warnings).toEqual([{ code: "partial-results", message: "Exa discarded 2 malformed result entries" }]);
	});

	it("falls back from empty highlights to text and summary", async () => {
		const result = await provider({ fetchImpl: async () => response({ results: [
			{ url: "https://example.com/text", highlights: ["", "  "], text: "Text excerpt." },
			{ url: "https://example.com/summary", highlights: [], summary: "Summary excerpt." },
		] }) }).search({ query: "q", maxResults: 2 }, new AbortController().signal, {});
		expect(result.results.map((item) => [item.excerpt, item.excerptKind])).toEqual([
			["Text excerpt.", "provider-excerpt"],
			["Summary excerpt.", "provider-summary"],
		]);
	});

	it("ignores malformed optional billing metadata", async () => {
		const result = await provider({ fetchImpl: async () => response({ costDollars: "unknown", results: [{ url: "https://example.com/valid" }] }) }).search(
			{ query: "q" },
			new AbortController().signal,
			{},
		);
		expect(result.usage).toBeUndefined();
	});

	it("requires an API key before network access", async () => {
		let calls = 0;
		const missing = createExaProvider({ endpoint: "https://exa.test/search", fetchImpl: async () => { calls += 1; return response(payload); } });
		await expect(missing.search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "exa", kind: "auth" });
		expect(calls).toBe(0);
	});

	it("preserves the body request ID when the HTTP header is absent", async () => {
		const result = await provider({ fetchImpl: async () => response(payload) }).search({ query: "q" }, new AbortController().signal, {});
		expect(result.requestId).toBe("exa-1");
	});

	it("does not report success when every result URL is malformed", async () => {
		const malformed = provider({ fetchImpl: async () => response({ results: [{ url: "not-a-url" }] }) });
		await expect(malformed.search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "exa", kind: "malformed" });
	});

	it("surfaces HTTP retry metadata without retrying", async () => {
		const failing = provider({ fetchImpl: async () => response({ error: "busy" }, 429, { "retry-after": "3", "x-request-id": "exa-429" }) });
		await expect(failing.search({ query: "q" }, new AbortController().signal, {})).rejects.toMatchObject({ provider: "exa", kind: "rateLimit", requestId: "exa-429", retryAfterMs: 3_000 });
	});
});
