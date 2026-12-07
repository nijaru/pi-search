import { describe, expect, it, jest } from "bun:test";
import type { ProviderAuthResult, ProviderContext } from "./contracts";
import { createGeminiProvider } from "./gemini";
import { createSearchRouter } from "./router";
import { executeSearch } from "./search";
import { MAX_SEARCH_ANSWER_LENGTH } from "./search-cleanup";
import { createWebSearchTool } from "./search-tool";

function response(body: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
	return new Response(JSON.stringify(body), { status, headers });
}

function context(apiKey: string | undefined = "gemini-test"): ProviderContext {
	const model = { id: "gemini-flash-lite-latest", provider: "google", api: "google-generative-ai", baseUrl: "https://gemini.test/v1beta" } as const;
	return {
		model,
		modelRegistry: { getModels: () => [model], getApiKeyAndHeaders: async () => ({ ok: true, ...(apiKey === undefined ? {} : { apiKey }) }) },
	};
}

function crossProviderContext(apiKey: string | undefined = "gemini-test"): ProviderContext {
	const model = { id: "gemini-flash-lite-latest", provider: "google", api: "google-generative-ai", baseUrl: "https://gemini.test/v1beta" } as const;
	return {
		model: undefined,
		modelRegistry: { getModels: () => [model], getApiKeyAndHeaders: async () => ({ ok: true, ...(apiKey === undefined ? {} : { apiKey }) }) },
	};
}

describe("GeminiProvider", () => {
	it("preserves usage and root response ids on blocked and unusable responses", async () => {
		const noUsage = createGeminiProvider({ fetchImpl: async () => response({ candidates: [] }) });
		await expect(noUsage.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ usage: undefined, fallbackSafe: false });
		for (const body of [{ promptFeedback: { blockReason: "SAFETY" } }, { candidates: [] }, { candidates: [null] }, { candidates: "invalid" }]) {
			const provider = createGeminiProvider({ fetchImpl: async () => response({ ...body, responseId: "gemini-billed", usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } }) });
			await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ requestId: "gemini-billed", usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 }, fallbackSafe: false });
		}
	});

	it("preserves transport diagnostics on normalization failure without overriding root identifiers", async () => {
		for (const responseId of [undefined, "root-id"]) {
			const provider = createGeminiProvider({ fetchImpl: async () => response({
				responseId, promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { totalTokenCount: 12 },
			}, 200, { "x-request-id": "header-id", "x-ratelimit-limit": "10", "x-ratelimit-remaining": "9" }) });
			await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
				requestId: responseId ?? "header-id", usage: { totalTokens: 12, rateLimits: { windows: [{ limit: 10, remaining: 9 }] } },
				rateLimits: { windows: [{ limit: 10, remaining: 9 }] }, fallbackSafe: false,
			});
		}
	});

	it("skips malformed candidates, parts, and chunks without shifting citation indices", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [null, [], { groundingMetadata: "bad" }, { content: { parts: [null, [], { text: "Answer" }] }, groundingMetadata: { groundingChunks: [null, { web: [] }, { web: { uri: "https://example.com/page" } }], groundingSupports: [{ groundingChunkIndices: [2] }] } }] }) });
		const result = await provider.search({ query: "q", mode: "keyword" }, new AbortController().signal, context());
		expect(result.results).toMatchObject([{ url: "https://example.com/page" }]);
		expect(result.answer).toMatchObject({ text: "Answer", citations: [{ url: "https://example.com/page" }] });
		expect(result.warnings.map((warning) => warning.code)).toEqual(["unsupported-option", "partial-results"]);
	});

	it("accepts header-only auth and preserves resolved routing and null deletions", async () => {
		const ctx = context();
		const cases: Array<{ auth: Extract<ProviderAuthResult, { ok: true }>; key: string | null; authorization: string | null }> = [
			{ auth: { ok: true, headers: { "X-Goog-Api-Key": "header-key", authorization: null } }, key: "header-key", authorization: null },
			{ auth: { ok: true, apiKey: "must-not-return", headers: { "x-goog-api-key": null, Authorization: "Bearer workload" } }, key: null, authorization: "Bearer workload" },
			{ auth: { ok: true, headers: { "x-goog-api-key": null, Authorization: "Bearer workload" } }, key: null, authorization: "Bearer workload" },
		];
		for (const { auth, key, authorization } of cases) {
			let calls = 0;
			const provider = createGeminiProvider({ fetchImpl: async (input, init) => {
				calls += 1;
				expect(String(input)).toBe("https://resolved.test/v1beta/models/gemini-flash-lite-latest:generateContent");
				const headers = new Headers(init?.headers);
				expect(headers.get("x-goog-api-key")).toBe(key);
				expect(headers.get("authorization")).toBe(authorization);
				return response({ candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com" } }] } }] });
			} });
			await provider.search({ query: "q" }, new AbortController().signal, { model: { ...ctx.model!, headers: { "x-goog-api-key": "catalog", authorization: "Bearer catalog" } }, modelRegistry: { getApiKeyAndHeaders: async () => ({ ...auth, baseUrl: "https://resolved.test/v1beta", env: { IDENTITY: "workload" } }) } });
			expect(calls).toBe(1);
		}
	});

	it("rejects deleted or empty auth before any network request", async () => {
		let calls = 0;
		const provider = createGeminiProvider({ fetchImpl: async () => { calls += 1; return response({}); } });
		for (const headers of [{ "X-Goog-Api-Key": null, Authorization: null }, { "X-Goog-Api-Key": "", Authorization: " " }]) {
			await expect(provider.search({ query: "q" }, new AbortController().signal, { model: context().model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "must-not-return", headers }) } })).rejects.toMatchObject({ kind: "auth", fallbackSafe: true });
		}
		expect(calls).toBe(0);
	});

	it("uses native Google Search grounding and returns grounding chunks", async () => {
		let seenBody: Record<string, unknown> | undefined;
		let seenHeaders: Headers | undefined;
		const provider = createGeminiProvider({ endpoint: "https://gemini.test/v1beta" , fetchImpl: async (_input, init) => {
			seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			seenHeaders = new Headers(init?.headers);
			return response({ candidates: [{ content: { parts: [{ text: "Grounded Gemini answer" }] }, groundingMetadata: { webSearchQueries: ["latest TypeScript release"], groundingChunks: [{ web: { uri: "https://example.com/page", title: "Example" } }], groundingSupports: [{ groundingChunkIndices: [0] }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } }, 200, { "content-type": "application/json", "x-request-id": "gemini-header" });
		} });
		const result = await provider.search({ query: "latest TypeScript release", maxResults: 1 }, new AbortController().signal, context());
		expect(seenBody).toMatchObject({ tools: [{ google_search: {} }], contents: [{ parts: [{ text: "latest TypeScript release" }] }], });
		expect(seenBody).not.toHaveProperty("generationConfig");
		expect(seenHeaders?.get("x-goog-api-key")).toBe("gemini-test");
		expect(seenHeaders?.get("authorization")).toBeNull();
		expect(result).toMatchObject({ provider: "gemini", requestId: "gemini-header", executionModel: "gemini-flash-lite-latest", usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12, searchQueries: 1 } });
		expect(result.results[0]).toMatchObject({ url: "https://example.com/page", title: "Example" });
		expect(result.answer).toMatchObject({ text: "Grounded Gemini answer", contentTrust: "untrusted", citations: [{ url: "https://example.com/page" }] });
	});

	it("lets an explicit x-goog-api-key win over the derived key", async () => {
		let seenHeaders: Headers | undefined;
		const provider = createGeminiProvider({ endpoint: "https://gemini.test/v1beta", fetchImpl: async (_input, init) => {
			seenHeaders = new Headers(init?.headers);
			return response({ candidates: [{ content: { parts: [{ text: "answer" }] }, groundingMetadata: { webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://example.com/page", title: "Example" } }], groundingSupports: [{ groundingChunkIndices: [0] }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
		} });
		const model = { id: "gemini-flash-lite-latest", provider: "google", api: "google-generative-ai", baseUrl: "https://gemini.test/v1beta" } as const;
		await provider.search({ query: "q", maxResults: 1 }, new AbortController().signal, {
			model,
			modelRegistry: { getModels: () => [model], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "derived", headers: { "x-goog-api-key": "explicit" } }) },
		});
		expect(seenHeaders?.get("x-goog-api-key")).toBe("explicit");
	});

	it("resolves Google grounding redirects to canonical source URLs", async () => {
		const redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";
		const calls: Array<{ url: string; method: string }> = [];
		const provider = createGeminiProvider({ fetchImpl: async (input, init) => {
			const url = String(input);
			calls.push({ url, method: init?.method ?? "GET" });
			if (init?.method === "HEAD") return new Response(null, { status: 302, headers: { location: "https://developers.google.com/gemini-api/docs/grounding" } });
			return response({ candidates: [{ content: { parts: [{ text: "Grounded answer" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: redirect, title: "Grounding docs" } }], groundingSupports: [{ groundingChunkIndices: [0] }] } }] });
		} });
		const result = await provider.search({ query: "grounding docs" }, new AbortController().signal, context());
		expect(calls).toEqual([{ url: "https://gemini.test/v1beta/models/gemini-flash-lite-latest:generateContent", method: "POST" }, { url: redirect, method: "HEAD" }]);
		expect(result.results[0]).toMatchObject({ url: "https://developers.google.com/gemini-api/docs/grounding", sourceUrl: redirect, domain: "developers.google.com" });
		expect(result.answer).toMatchObject({ citations: [{ url: "https://developers.google.com/gemini-api/docs/grounding" }] });
	});

	it("probes each grounding redirect once and deduplicates by its resolved URL", async () => {
		const first = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/first";
		const second = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/second";
		const probes: string[] = [];
		const provider = createGeminiProvider({ fetchImpl: async (input, init) => {
			if (init?.method === "HEAD") {
				probes.push(String(input));
				return new Response(null, { status: 302, headers: { location: `https://example.com/${String(input).split("/").at(-1)}` } });
			}
			return response({ candidates: [
				{ groundingMetadata: { groundingChunks: [first, first].map(uri => ({ web: { uri } })) } },
				{ groundingMetadata: { groundingChunks: [first, second].map(uri => ({ web: { uri } })) } },
			] });
		} });
		const result = await provider.search({ query: "q", maxResults: 2 }, new AbortController().signal, context());
		expect(probes).toEqual([first, second]);
		expect(result.results.map(({ url }) => url)).toEqual(["https://example.com/first", "https://example.com/second"]);
	});

	it("does not blend alternate or thought text into a cited Gemini answer", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [
			{ content: { parts: [{ text: "Uncited alternative." }] } },
			{ content: { parts: [{ text: "Thought summary.", thought: true }, { text: "Cited answer." }] }, groundingMetadata: {
				groundingChunks: [{ web: { uri: "https://example.com/page" } }], groundingSupports: [{ groundingChunkIndices: [0] }],
			} },
		] }) });
		const result = await provider.search({ query: "q", answerMode: "auto" }, new AbortController().signal, context());
		expect(result.answer).toMatchObject({ text: "Cited answer.", citations: [{ url: "https://example.com/page" }] });
	});

	it("keeps the Google grounding URL when canonical resolution fails", async () => {
		const redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";
		const provider = createGeminiProvider({ fetchImpl: async (_input, init) => {
			if (init?.method === "HEAD") throw new Error("lookup failed");
			return response({ candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: redirect } }] } }] });
		} });
		const result = await provider.search({ query: "q" }, new AbortController().signal, context());
		expect(result.results[0]).toMatchObject({ url: redirect, domain: "vertexaisearch.cloud.google.com" });
	});

	it("returns Google links and usage before the search deadline even when a redirect probe hangs", async () => {
		jest.useFakeTimers({ now: 0 });
		const caller = new AbortController();
		try {
			const redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";
			let notifyPost!: () => void;
			let notifyProbe!: (signal: AbortSignal | null | undefined) => void;
			const postStarted = new Promise<void>(resolve => { notifyPost = resolve; });
			const probeStarted = new Promise<AbortSignal | null | undefined>(resolve => { notifyProbe = resolve; });
			const provider = createGeminiProvider({ fetchImpl: async (_input, init) => {
				if (init?.method === "HEAD") {
					notifyProbe(init.signal);
					return new Promise<Response>(() => {}); // A fetch implementation that ignores abort.
				}
				const delayed = new Promise<void>(resolve => setTimeout(resolve, 900));
				notifyPost();
				await delayed;
				return response({ responseId: "known-id", usageMetadata: { totalTokenCount: 32 }, candidates: [{
					groundingMetadata: { groundingChunks: [{ web: { uri: redirect } }], webSearchQueries: ["q"] },
				}] });
			} });
			const tool = createWebSearchTool(createSearchRouter({ providers: [provider] }), { timeoutMs: 1_000 });
			const model = context().model!;
			const piContext = { model, modelRegistry: {
				getAvailable: () => [model], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }),
			} } as never;
			const outcome = tool.execute("gemini-timeout", { query: "q" }, caller.signal, undefined, piContext)
				.then(result => ({ result }), error => ({ error }));
			await postStarted;
			jest.advanceTimersByTime(900);
			const probeSignal = await probeStarted;
			jest.advanceTimersByTime(50);
			expect(probeSignal?.aborted).toBe(true);
			expect(await outcome).toMatchObject({ result: { details: {
				results: [{ url: redirect }], requestId: "known-id", usage: { totalTokens: 32, searchQueries: 1 },
			}, usage: { totalTokens: 32 } } });
			expect(jest.getTimerCount()).toBe(0);
		} finally {
			caller.abort();
			jest.useRealTimers();
		}
	});

	it("honors caller cancellation during a redirect probe", async () => {
		const caller = new AbortController();
		const redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";
		let probeSignal: AbortSignal | null | undefined;
		const provider = createGeminiProvider({ fetchImpl: async (_input, init) => {
			if (init?.method === "HEAD") {
				probeSignal = init.signal;
				caller.abort();
				return new Promise<Response>(() => {});
			}
			return response({ candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: redirect } }] } }] });
		} });
		await expect(provider.search({ query: "q" }, caller.signal, context())).rejects.toMatchObject({ kind: "canceled" });
		expect(probeSignal?.aborted).toBe(true);
	});

	it("uses an explicitly selected registry Gemini model when another model is active", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [{ content: { parts: [{ text: "Cross-provider answer" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/page" } }], groundingSupports: [{ groundingChunkIndices: [0] }] } }] }) });
		const result = await provider.search({ query: "q", executionModel: "gemini-flash-lite-latest" }, new AbortController().signal, crossProviderContext());
		expect(result.executionModel).toBe("gemini-flash-lite-latest");
	});

	it("keeps usable sources and query attribution when optional token metadata is malformed", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({
			usageMetadata: "invalid",
			candidates: [{ groundingMetadata: {
				webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://example.com/" } }],
			} }],
		}) });
		const result = await provider.search({ query: "q" }, new AbortController().signal, context());
		expect(result.results.map(({ url }) => url)).toEqual(["https://example.com/"]);
		expect(result.usage).toEqual({ searchQueries: 1 });
		expect(result.warnings).toMatchObject([{ code: "partial-results" }]);
	});

	it("does not create an answer when grounding supports do not identify citations", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [{ content: { parts: [{ text: "Uncited answer" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/page" } }] } }] }) });
		const result = await provider.search({ query: "q" }, new AbortController().signal, context());
		expect(result.answer).toBeUndefined();
	});

	it.each([true, false])("keeps only citations in the retained answer prefix (prefix cited: %s)", async (prefixCited) => {
		const prefix = "https://example.com/prefix";
		const tail = "https://example.com/tail";
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [{
			content: { parts: [{ text: `Cited intro.${"x".repeat(MAX_SEARCH_ANSWER_LENGTH)}` }, { text: "Cited ending." }] },
			groundingMetadata: {
				groundingChunks: [prefix, tail].map(uri => ({ web: { uri } })),
				groundingSupports: [
					...(prefixCited ? [{ groundingChunkIndices: [0], segment: { endIndex: 12 } }] : []),
					{ groundingChunkIndices: [1], segment: { partIndex: 1, endIndex: 13 } },
				],
			},
		}] }) });
		const result = await executeSearch(provider, { query: "q", answerMode: "auto" }, { context: context() });
		expect(result.results.map(({ url }) => url)).toEqual([prefix, tail]);
		if (prefixCited) {
			expect(result.answer?.text).toHaveLength(MAX_SEARCH_ANSWER_LENGTH);
			expect(result.answer?.citations).toEqual([{ url: prefix, startIndex: 0, endIndex: 12 }]);
		} else expect(result.answer).toBeUndefined();
	});

	it("stops the answer prefix before a split surrogate pair", async () => {
		const prefix = "a".repeat(MAX_SEARCH_ANSWER_LENGTH - 1);
		const url = "https://example.com/";
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [{
			content: { parts: [{ text: `${prefix}🌍` }, { text: "Later text" }] },
			groundingMetadata: {
				groundingChunks: [{ web: { uri: url } }],
				groundingSupports: [{ groundingChunkIndices: [0], segment: { endIndex: 1 } }],
			},
		}] }) });
		const result = await executeSearch(provider, { query: "q", answerMode: "auto" }, { context: context() });
		expect(result.answer?.text).toBe(prefix);
		expect(result.answer?.citations).toEqual([{ url, startIndex: 0, endIndex: 1 }]);
	});

	it("rejects a completed response without usable sources but keeps its reported usage", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({
			usageMetadata: { totalTokenCount: 32 },
			candidates: [
				{ content: { parts: [{ text: "Unsearchable answer" }] }, groundingMetadata: { webSearchQueries: ["q", "", "q"] } },
				{ groundingMetadata: { webSearchQueries: ["other", "q"] } },
			],
		}) });
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
			provider: "gemini", kind: "malformed", usage: { totalTokens: 32, searchQueries: 2 }, fallbackSafe: false,
		});
	});

	it("rejects domain and date/social constraints because grounding cannot enforce them", async () => {
		const provider = createGeminiProvider({ fetchImpl: async () => response({ candidates: [] }) });
		await expect(provider.search({ query: "q", domains: { exclude: ["example.com"] } }, new AbortController().signal, context())).rejects.toMatchObject({ provider: "gemini", kind: "unsupported" });
		await expect(provider.search({ query: "q", dateRange: { from: "2026-01-01" } }, new AbortController().signal, context())).rejects.toMatchObject({ provider: "gemini", kind: "unsupported" });
	});

	it("reports blocked and truncated grounding responses", async () => {
		const blocked = createGeminiProvider({ fetchImpl: async () => response({ promptFeedback: { blockReason: "SAFETY" }, candidates: [] }) });
		await expect(blocked.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ provider: "gemini", kind: "http" });
		const truncated = createGeminiProvider({ fetchImpl: async () => response({ candidates: [{ finishReason: "MAX_TOKENS", groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com" } }] } }] }) });
		const result = await truncated.search({ query: "q" }, new AbortController().signal, context());
		expect(result.warnings).toContainEqual(expect.objectContaining({ code: "partial-results" }));
	});

	it("does not call the network when model authentication is unavailable", async () => {
		let calls = 0;
		const provider = createGeminiProvider({ fetchImpl: async () => { calls += 1; return response({ candidates: [] }); } });
		await expect(provider.search({ query: "q" }, new AbortController().signal, context(""))).rejects.toMatchObject({ provider: "gemini", kind: "auth" });
		expect(calls).toBe(0);
	});
});
