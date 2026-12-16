import { describe, expect, it } from "bun:test";
import type { SearchResponse } from "./contracts";
import { cleanupSearchResponse, MAX_SEARCH_ANSWER_LENGTH, searchUrlIdentity } from "./search-cleanup";
import { validateSearchRequest } from "./search";

describe("search result cleanup", () => {
	it("normalizes URL identity, preserves the raw URL, merges metadata, and limits after deduplication", () => {
		const request = validateSearchRequest({ query: "  q  ", maxResults: 1 });
		const response: SearchResponse = {
			query: "wrong",
			provider: "wrong",
			results: [
				{
					url: "https://EXAMPLE.com:443/page#section",
					title: " ",
					provider: "wrong",
					searchQuery: "wrong",
				},
				{
					url: "https://example.com/page",
					title: "Useful title",
					excerpt: "Useful excerpt",
					excerptKind: "provider-excerpt",
					sourceId: "source-1",
					provider: "wrong",
					searchQuery: "wrong",
				},
				{
					url: "https://example.com/second",
					provider: "wrong",
					searchQuery: "wrong",
				},
			],
			appliedOptions: ["maxResults"],
			warnings: [],
		};

		const cleaned = cleanupSearchResponse(response, request, "brave");
		expect(cleaned.query).toBe("q");
		expect(cleaned.provider).toBe("brave");
		expect(cleaned.results).toEqual([
			{
				url: "https://example.com/page",
				sourceUrl: "https://EXAMPLE.com:443/page#section",
				title: "Useful title",
				domain: "example.com",
				excerpt: "Useful excerpt",
				excerptKind: "provider-excerpt",
				provider: "brave",
				searchQuery: "q",
				sourceId: "source-1",
			},
		]);
	});

	it.each(["provider-excerpt", "provider-summary", "provider-text"] as const)("preserves %s provenance when bounding and merging duplicate URLs", (excerptKind) => {
		const request = validateSearchRequest({ query: "q" });
		const response = cleanupSearchResponse({
			query: "q", provider: "deepseek", appliedOptions: [], warnings: [],
			results: [
				{ url: "https://example.com/page", provider: "deepseek", searchQuery: "q" },
				{ url: "https://example.com/page#duplicate", provider: "deepseek", searchQuery: "q", excerpt: "a".repeat(5_000), excerptKind },
				{ url: "https://example.com/page", provider: "deepseek", searchQuery: "q", excerpt: "Later text", excerptKind: "provider-text" },
			],
		}, request, "deepseek");
		expect(response.results).toHaveLength(1);
		expect(response.results[0]).toMatchObject({ excerpt: "a".repeat(4_000), excerptKind });
	});

	it.each([undefined, "page-text", "provider-answer"])("omits text with invalid provenance %j without guessing from provider identity", (excerptKind) => {
		// Exercise runtime validation for an untyped/malformed adapter boundary.
		const response = {
			query: "q", provider: "deepseek", executionModel: "model", requestId: "id", usage: { totalTokens: 5 }, appliedOptions: [], warnings: [],
			results: [{ url: "https://example.com/", excerpt: "Unclassified text", excerptKind, sourceId: "source", provider: "deepseek", searchQuery: "q" }],
			answer: { text: "Answer", contentTrust: "untrusted", provider: "deepseek", citations: [{ url: "https://example.com/" }] },
		} as unknown as SearchResponse;
		const cleaned = cleanupSearchResponse(response, validateSearchRequest({ query: "q" }), "deepseek");
		expect(cleaned).toMatchObject({ executionModel: "model", requestId: "id", usage: { totalTokens: 5 }, answer: { citations: [{ url: "https://example.com/" }] } });
		expect(cleaned.results[0]).toMatchObject({ url: "https://example.com/", sourceId: "source" });
		expect(cleaned.results[0]).not.toHaveProperty("excerpt");
		expect(cleaned.results[0]).not.toHaveProperty("excerptKind");
		expect(cleaned.warnings).toContainEqual({ code: "partial-results", message: expect.stringContaining("missing or invalid provenance") });
	});

	it("removes orphan provenance when empty text is normalized away", () => {
		const response = cleanupSearchResponse({
			query: "q", provider: "exa", appliedOptions: [], warnings: [],
			results: [{ url: "https://example.com/", provider: "exa", searchQuery: "q", excerpt: "   ", excerptKind: "provider-summary" }],
		}, validateSearchRequest({ query: "q" }), "exa");
		expect(response.results[0]).not.toHaveProperty("excerpt");
		expect(response.results[0]).not.toHaveProperty("excerptKind");
	});

	it("rejects non-http URLs and embedded credentials while reporting discarded results", () => {
		const request = validateSearchRequest({ query: "q" });
		const cleaned = cleanupSearchResponse({
			query: "q",
			provider: "brave",
			results: [
				{ url: "javascript:alert(1)", provider: "brave", searchQuery: "q" },
				{ url: "file:///tmp/private", provider: "brave", searchQuery: "q" },
				{ url: "https://user:pass@example.com/", provider: "brave", searchQuery: "q" },
				{ url: `https://example.com/${"x".repeat(8_200)}`, provider: "brave", searchQuery: "q" },
			],
			appliedOptions: [],
			warnings: [],
		}, request, "brave");

		expect(cleaned.results).toEqual([]);
		expect(cleaned.warnings.at(-1)).toMatchObject({ code: "partial-results" });
	});

	it("enforces include and exclude domains after provider normalization", () => {
		const request = validateSearchRequest({
			query: "q",
			domains: { include: ["example.com"], exclude: ["blocked.example.com"] },
		});
		const cleaned = cleanupSearchResponse({
			query: "q",
			provider: "brave",
			results: [
				{ url: "https://sub.example.com/ok", provider: "brave", searchQuery: "q" },
				{ url: "https://blocked.example.com/no", provider: "brave", searchQuery: "q" },
				{ url: "https://example.com.evil.test/no", provider: "brave", searchQuery: "q" },
				{ url: "https://other.test/no", provider: "brave", searchQuery: "q" },
			],
			appliedOptions: [],
			warnings: [],
		}, request, "brave");

		expect(cleaned.results.map((result) => result.url)).toEqual(["https://sub.example.com/ok"]);
		expect(cleaned.appliedOptions).toContain("domains");
		expect(cleaned.warnings.at(-1)).toMatchObject({ code: "partial-results", message: expect.stringContaining("3 result entries") });
	});

	it("removes unaligned answers and evidence-mode answers", () => {
		const response: SearchResponse = {
			query: "q",
			provider: "openai",
			results: [{ url: "https://example.com", provider: "openai", searchQuery: "q" }],
			answer: { text: "do not keep this", contentTrust: "untrusted", provider: "openai", citations: [{ url: "https://other.example" }] },
			appliedOptions: [],
			warnings: [],
		};
		expect(cleanupSearchResponse(response, validateSearchRequest({ query: "q" }), "openai").answer).toBeUndefined();
		expect(cleanupSearchResponse({ ...response, answer: { ...response.answer!, citations: [{ url: "https://example.com" }] } }, validateSearchRequest({ query: "q", answerMode: "evidence" }), "openai").answer).toBeUndefined();
	});

	it("preserves answer text exactly so provider citation offsets remain valid", () => {
		const text = "  cited claim\n";
		const response: SearchResponse = {
			query: "q", provider: "openai", results: [{ url: "https://example.com/", provider: "openai", searchQuery: "q" }],
			answer: { text, contentTrust: "untrusted", provider: "openai", citations: [{ url: "https://example.com/", startIndex: 2, endIndex: 13 }] },
			appliedOptions: [], warnings: [],
		};
		const answer = cleanupSearchResponse(response, validateSearchRequest({ query: "q" }), "openai").answer;
		expect(answer?.text).toBe(text);
		expect(answer?.citations[0]).toMatchObject({ startIndex: 2, endIndex: 13 });
	});

	it("retains original source URLs and upstream provenance from pre-normalized adapters", () => {
		const response: SearchResponse = {
			query: "q", provider: "cloudflare", upstreamProvider: "exa",
			results: [{ url: "https://example.com/page", sourceUrl: "https://EXAMPLE.com/page#section", provider: "cloudflare", upstreamProvider: "exa", searchQuery: "q" }],
			appliedOptions: [], warnings: [],
		};
		const cleaned = cleanupSearchResponse(response, validateSearchRequest({ query: "q" }), "cloudflare");
		expect(cleaned.results[0]).toMatchObject({ sourceUrl: "https://EXAMPLE.com/page#section", provider: "cloudflare", upstreamProvider: "exa" });
	});

	it("preserves opaque percent-encoded paths rather than inventing a different source URL", () => {
		const nested = "https://help.openai.com/en/articles/20001106-codex-rate-card%25252525252560.apk";
		expect(cleanupSearchResponse({
			query: "q",
			provider: "brave",
			results: [{ url: nested, provider: "brave", searchQuery: "q" }],
			appliedOptions: [],
			warnings: [],
		}, validateSearchRequest({ query: "q" }), "brave").results).toEqual([{
			url: nested,
			domain: "help.openai.com",
			provider: "brave",
			searchQuery: "q",
		}]);
		expect(searchUrlIdentity("https://example.com/file%252525literal?signature=opaque")).toBe("https://example.com/file%252525literal?signature=opaque");
		expect(searchUrlIdentity("https://example.com/%2525literal")).toBe("https://example.com/%2525literal");
		expect(searchUrlIdentity("https://example.com/%2Freserved%3Fvalue")).toBe("https://example.com/%2Freserved%3Fvalue");
	});

	it("warns when a provider answer is truncated", () => {
		const result = cleanupSearchResponse({
			query: "q",
			provider: "brave",
			results: [{ url: "https://example.com/", provider: "brave", searchQuery: "q" }],
			appliedOptions: [],
			warnings: [],
			answer: {
				text: "a".repeat(MAX_SEARCH_ANSWER_LENGTH + 1),
				contentTrust: "untrusted",
				provider: "brave",
				citations: [{ url: "https://example.com/" }],
			},
		}, validateSearchRequest({ query: "q" }), "brave");
		expect(result.answer?.text).toHaveLength(MAX_SEARCH_ANSWER_LENGTH);
		expect(result.warnings).toContainEqual(expect.objectContaining({ message: expect.stringContaining("truncated") }));
	});

	it("discards out-of-range duplicates before merging their metadata", () => {
		const request = validateSearchRequest({ query: "q", dateRange: { from: "2026-01-01" } });
		const source = { url: "https://example.com/post", provider: "brave" as const, searchQuery: "q" };
		const old = { ...source, publishedAt: "2025-01-01", title: "Old title" };
		const current = { ...source, publishedAt: "2026-01-02" };
		for (const results of [[old, current], [current, old]]) {
			const cleaned = cleanupSearchResponse({ query: "q", provider: "brave", results, appliedOptions: [], warnings: [] }, request, "brave");
			expect(cleaned.results).toHaveLength(1);
			expect(cleaned.results[0]?.publishedAt).toBe(current.publishedAt);
			expect(cleaned.results[0]?.title).toBeUndefined();
		}
	});

	it("applies inclusive date bounds centrally and warns about undated evidence", () => {
		const request = validateSearchRequest({ query: "q", dateRange: { from: "2026-01-02", to: "2026-01-03" } });
		const result = (url: string, publishedAt?: string) => ({ url, provider: "brave" as const, searchQuery: "q", ...(publishedAt === undefined ? {} : { publishedAt }) });
		const cleaned = cleanupSearchResponse({
			query: "q",
			provider: "brave",
			results: [
				result("https://example.com/start", "2026-01-02T00:00:00.000Z"),
				result("https://example.com/end", "2026-01-03T23:59:59.999Z"),
				result("https://example.com/before", "2026-01-01T23:59:59.999Z"),
				result("https://example.com/after", "2026-01-04T00:00:00.000Z"),
				result("https://example.com/undated"),
			],
			appliedOptions: [],
			warnings: [],
		}, request, "brave");

		expect(cleaned.results.map((item) => item.url)).toEqual([
			"https://example.com/start",
			"https://example.com/end",
			"https://example.com/undated",
		]);
		expect(cleaned.appliedOptions).toContain("dateRange");
		expect(cleaned.warnings).toContainEqual({ code: "partial-results", message: "Search removed 2 result entries outside the requested date range" });
		expect(cleaned.warnings).toContainEqual({ code: "partial-results", option: "dateRange", message: "Search could not verify the publication date of 1 result entry against the requested date range" });
	});

	it("keeps answer citations aligned when date filtering removes a source", () => {
		const request = validateSearchRequest({ query: "q", dateRange: { from: "2026-01-02T06:00:00Z", to: "2026-01-02T12:00:00Z" } });
		const cleaned = cleanupSearchResponse({
			query: "q",
			provider: "brave",
			results: [
				{ url: "https://example.com/keep", provider: "brave", searchQuery: "q", publishedAt: "2026-01-02T07:00:00.000Z" },
				{ url: "https://example.com/late", provider: "brave", searchQuery: "q", publishedAt: "2026-01-02T12:00:00.001Z" },
			],
			answer: {
				text: "First claim. Second claim.",
				contentTrust: "untrusted",
				provider: "brave",
				citations: [
					{ url: "https://example.com/keep", startIndex: 0, endIndex: 12 },
					{ url: "https://example.com/late", startIndex: 13, endIndex: 26 },
				],
			},
			appliedOptions: [],
			warnings: [],
		}, request, "brave");

		expect(cleaned.results.map((item) => item.url)).toEqual(["https://example.com/keep"]);
		expect(cleaned.answer?.citations.map((citation) => citation.url)).toEqual(["https://example.com/keep"]);
		expect(cleaned.answer?.citations[0]).toMatchObject({ startIndex: 0, endIndex: 12 });
	});

	it("does not treat unrelated provider warning prose as date verification", () => {
		const request = validateSearchRequest({ query: "q", dateRange: { from: "2026-01-02" } });
		const response = cleanupSearchResponse({
			query: "q", provider: "brave",
			results: [{ url: "https://example.com/undated", provider: "brave", searchQuery: "q" }],
			appliedOptions: [], warnings: [{ code: "partial-results", message: "Provider changed its publication date display" }],
		}, request, "brave");
		expect(response.warnings).toContainEqual({ code: "partial-results", option: "dateRange", message: expect.stringContaining("could not verify") });
		expect(cleanupSearchResponse(response, request, "brave").warnings).toEqual(response.warnings);
	});

	it("does not duplicate a provider's own date-range warning", () => {
		const request = validateSearchRequest({ query: "q", dateRange: { from: "2026-01-02" } });
		const cleaned = cleanupSearchResponse({
			query: "q",
			provider: "deepseek",
			results: [{ url: "https://example.com/undated", provider: "deepseek", searchQuery: "q" }],
			appliedOptions: ["dateRange"],
			warnings: [{ code: "partial-results", option: "dateRange", message: "DeepSeek could not verify the publication date of 1 result entry against the requested date range" }],
		}, request, "deepseek");
		expect(cleaned.warnings.filter((item) => item.message.startsWith("Search could not verify"))).toHaveLength(0);
	});
});
