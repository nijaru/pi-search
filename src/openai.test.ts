import { describe, expect, it } from "bun:test";
import type { ProviderContext, SearchRequest } from "./contracts";
import { buildOpenAIRequest, createOpenAIProvider, normalizeOpenAIResponse, type OpenAIFetch } from "./openai";

function model(provider: "openai" = "openai", api = "openai-responses") {
	return {
		id: "gpt-5.4",
		provider,
		api,
		baseUrl: "https://api.openai.com/v1",
	};
}

function context(provider: "openai" = "openai", apiKey = "test-key"): ProviderContext {
	return {
		model: model(provider),
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey, headers: { "x-test-auth": "yes" } }),
		},
	};
}

function response(body: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

const request: SearchRequest = {
	query: "latest TypeScript release",
	maxResults: 2,
	domains: { include: ["typescriptlang.org"] },
};

const payload = {
	id: "resp-123",
	status: "completed",
	usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
	output: [
		{
			type: "message",
			content: [
				{
					type: "output_text",
					text: "TypeScript's latest release is documented here.",
					annotations: [
						{ type: "url_citation", url: "https://typescriptlang.org/docs?utm_source=openai", title: "TypeScript docs", start_index: 0, end_index: 42 },
					],
				},
			],
		},
		{
			type: "web_search_call",
			action: {
				sources: [
					{ id: "source-1", url: "https://typescriptlang.org/docs", title: "TypeScript docs", snippet: "Release information." },
					{ url: "https://example.com/ignored" },
				],
			},
		},
	],
};

describe("OpenAIProvider", () => {
	it("marks predispatch model unavailability safe without automatically using pro or ultra", async () => {
		let calls = 0;
		const provider = createOpenAIProvider({ provider: "openai", fetchImpl: async () => { calls += 1; return response(payload); } });
		for (const id of ["gpt-5-pro", "gpt-5-ultra"]) {
			const expensive = { ...model(), id };
			const ctx: ProviderContext = { model: expensive, modelRegistry: { getModels: () => [expensive], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) } };
			await expect(provider.search({ query: "q" }, new AbortController().signal, ctx)).rejects.toMatchObject({ kind: "unsupported", fallbackSafe: true });
			expect(calls).toBe(0);
		}
		await expect(provider.search({ query: "q", executionModel: "missing" }, new AbortController().signal, context())).rejects.toMatchObject({ kind: "unsupported", fallbackSafe: true });
		expect(calls).toBe(0);
		for (const id of ["gpt-5-pro", "gpt-5-ultra"]) {
			const expensive = { ...model(), id };
			await provider.search({ query: "q", executionModel: id }, new AbortController().signal, { model: expensive, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) } });
		}
		expect(calls).toBe(2);
	});

	it("preserves billed usage and response ids on JSON and SSE failures", async () => {
		const failures = [
			{ ...payload, status: "incomplete" },
			{ ...payload, status: "failed" },
			{ ...payload, output: [{ type: "web_search_call", status: "failed" }] },
			{ ...payload, output: [] },
		];
		for (const failure of failures) {
			expect(() => normalizeOpenAIResponse(failure, { query: "q" })).toThrow(expect.objectContaining({ requestId: "resp-123", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, billedUnits: 30, billedUnit: "tokens" }, fallbackSafe: false }));
			const provider = createOpenAIProvider({ provider: "openai", fetchImpl: async () => response(failure) });
			await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ requestId: "resp-123", usage: { totalTokens: 30 }, fallbackSafe: false });
		}
		const noStatus = createOpenAIProvider({ provider: "openai", fetchImpl: async () => response({ ...payload, status: undefined }) });
		await expect(noStatus.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ kind: "malformed", retryable: false, requestId: "resp-123", usage: { totalTokens: 30 }, fallbackSafe: false });
		expect(() => normalizeOpenAIResponse({ status: "failed" }, { query: "q" })).toThrow(expect.objectContaining({ usage: undefined, fallbackSafe: false }));
		for (const type of ["response.failed", "response.incomplete", "error"]) {
			const provider = createOpenAIProvider({ provider: "openai", fetchImpl: async () => response(`data: ${JSON.stringify({ type, response: { ...payload, status: "failed" } })}\n\n`) });
			await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ requestId: "resp-123", usage: { totalTokens: 30 }, fallbackSafe: false });
		}
	});

	it("normalizes citations and sources as inspectable evidence", () => {
		const result = normalizeOpenAIResponse(payload, request, "openai");
		expect(result).toMatchObject({ query: request.query, provider: "openai", requestId: "resp-123", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, billedUnits: 30, billedUnit: "tokens" } });
		expect(result.answer).toMatchObject({
			text: "TypeScript's latest release is documented here.",
			contentTrust: "untrusted",
			citations: [{ url: "https://typescriptlang.org/docs", title: "TypeScript docs", startIndex: 0, endIndex: 42 }],
		});
		expect(result.results).toEqual([
			{
				url: "https://typescriptlang.org/docs",
				sourceUrl: "https://typescriptlang.org/docs?utm_source=openai",
				title: "TypeScript docs",
				domain: "typescriptlang.org",
				excerpt: "Release information.",
				excerptKind: "provider-text",
				provider: "openai",
				searchQuery: request.query,
				sourceId: "source-1",
			},
			{
				url: "https://example.com/ignored",
				domain: "example.com",
				provider: "openai",
				searchQuery: request.query,
			},
		]);
	});

	it("omits null header overrides instead of sending literal null", async () => {
		let seenHeaders: Headers | undefined;
		const provider = createOpenAIProvider({
			provider: "openai",
			endpoint: "https://example.test/v1/responses",
			fetchImpl: (async (_input, init) => {
				seenHeaders = new Headers(init?.headers);
				return response(payload);
			}) as OpenAIFetch,
		});

		await provider.search(request, new AbortController().signal, {
			model: { ...model(), headers: { "x-disabled": "model-value" } },
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: { "x-disabled": null, "x-auth": "yes" } }),
			},
		});

		expect(seenHeaders?.get("x-disabled")).toBeNull();
		expect(seenHeaders?.get("x-auth")).toBe("yes");
	});

	it("requests native search through the active model registry", async () => {
		let seenUrl = "";
		let seenInit: RequestInit | undefined;
		const provider = createOpenAIProvider({
			provider: "openai",
			endpoint: "https://example.test/v1/responses",
			fetchImpl: (async (input, init) => {
				seenUrl = String(input);
				seenInit = init;
				return response(payload);
			}) as OpenAIFetch,
		});

		const result = await provider.search(request, new AbortController().signal, context());
		const body = JSON.parse(String(seenInit?.body)) as Record<string, unknown>;
		expect(seenUrl).toBe("https://example.test/v1/responses");
		const requestHeaders = new Headers(seenInit?.headers);
		expect(requestHeaders.get("authorization")).toBe("Bearer test-key");
		expect(requestHeaders.get("x-test-auth")).toBe("yes");
		expect(body).toMatchObject({ model: "gpt-5.4", stream: true, tool_choice: "required", store: false });
		expect(body.tools).toEqual([{ type: "web_search", filters: { allowed_domains: ["typescriptlang.org"] } }]);
		expect(result).toMatchObject({
			provider: "openai",
			requestId: "resp-123",
			appliedOptions: ["maxResults", "mode", "domains"],
			warnings: [],
		});
	});

	it("omits the output-token cap only for direct ChatGPT OAuth requests", async () => {
		for (const [baseUrl, apiKey, capped] of [
			["https://api.openai.com/v1", "chatgpt-access-token", false],
			["https://api.openai.com/v1", "sk-test-key", true],
			["https://proxy.example/v1", "proxy-token", true],
		] as const) {
			let sent: Record<string, unknown> | undefined;
			const provider = createOpenAIProvider({
				provider: "openai",
				fetchImpl: async (_input, init) => {
					sent = JSON.parse(String(init?.body));
					return response(payload);
				},
			});
			await provider.search(request, new AbortController().signal, {
				model: model(),
				modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey, baseUrl }) },
			});
			expect(sent?.max_output_tokens).toBe(capped ? 2_048 : undefined);
		}
	});

	it("selects an authenticated registry model when another provider is active", async () => {
		let authenticatedModel = "";
		let body: Record<string, unknown> | undefined;
		const searchModel = { ...model("openai"), id: "gpt-5.5" };
		const provider = createOpenAIProvider({
			provider: "openai",
			endpoint: "https://example.test/v1/responses",
			fetchImpl: (async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return response(payload);
			}) as OpenAIFetch,
		});
		await provider.search({ query: "q" }, new AbortController().signal, {
			model: { id: "deepseek-chat", provider: "openrouter", api: "openai-completions", baseUrl: "https://openrouter.test" },
			modelRegistry: {
				getModels: () => [searchModel],
				getApiKeyAndHeaders: async (requested) => { authenticatedModel = requested.id; return { ok: true, apiKey: "registry-key" }; },
			},
		});
		expect(authenticatedModel).toBe("gpt-5.5");
		expect(body?.model).toBe("gpt-5.5");
	});

	it("prefers an authenticated Luna model for native search", async () => {
		let authenticatedModel = "";
		let body: Record<string, unknown> | undefined;
		const luna = { ...model("openai"), id: "gpt-5.6-luna" };
		const fallback = { ...model("openai"), id: "gpt-5.5" };
		const provider = createOpenAIProvider({
			provider: "openai",
			endpoint: "https://example.test/v1/responses",
			fetchImpl: (async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return response(payload);
			}) as OpenAIFetch,
		});
		await provider.search({ query: "q" }, new AbortController().signal, {
			model: { ...model("openai"), id: "gpt-5.6-sol" },
			modelRegistry: {
				getModels: () => [fallback, luna],
				getApiKeyAndHeaders: async (requested) => { authenticatedModel = requested.id; return { ok: true, apiKey: "registry-key" }; },
			},
		});
		expect(authenticatedModel).toBe("gpt-5.6-luna");
		expect(body?.model).toBe("gpt-5.6-luna");
	});

	it("falls back during model selection when Luna authentication is unavailable", async () => {
		const attempts: string[] = [];
		let body: Record<string, unknown> | undefined;
		const luna = { ...model("openai"), id: "gpt-5.6-luna" };
		const fallback = { ...model("openai"), id: "gpt-5.5" };
		const provider = createOpenAIProvider({
			provider: "openai",
			endpoint: "https://example.test/v1/responses",
			fetchImpl: (async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return response(payload);
			}) as OpenAIFetch,
		});
		await provider.search({ query: "q" }, new AbortController().signal, {
			model: { ...model("openai"), id: "gpt-5.6-sol" },
			modelRegistry: {
				getModels: () => [fallback, luna],
				getApiKeyAndHeaders: async (requested) => {
					attempts.push(requested.id);
					return requested.id === luna.id ? { ok: false, error: "not configured" } : { ok: true, apiKey: "registry-key" };
				},
			},
		});
		expect(attempts).toEqual(["gpt-5.6-luna", "gpt-5.5"]);
		expect(body?.model).toBe("gpt-5.5");
	});

	it("does not authenticate another OpenAI candidate after cancellation", async () => {
		const controller = new AbortController();
		const attempts: string[] = [];
		let requests = 0;
		const luna = { ...model("openai"), id: "gpt-5.6-luna" };
		const fallback = { ...model("openai"), id: "gpt-5.5" };
		const provider = createOpenAIProvider({ provider: "openai", fetchImpl: async () => { requests++; return response(payload); } });
		await expect(provider.search({ query: "q" }, controller.signal, {
			modelRegistry: {
				getModels: () => [fallback, luna],
				getApiKeyAndHeaders: async (requested) => {
					attempts.push(requested.id);
					controller.abort();
					return { ok: false, error: "not configured" };
				},
			},
		})).rejects.toMatchObject({ kind: "canceled" });
		expect(attempts).toEqual([luna.id]);
		expect(requests).toBe(0);
	});

	it("honors an explicit OpenAI search model, including normally excluded models", async () => {
		let body: Record<string, unknown> | undefined;
		const selected = { ...model("openai"), id: "gpt-5.6-pro" };
		const provider = createOpenAIProvider({
			provider: "openai",
			endpoint: "https://example.test/v1/responses",
			fetchImpl: (async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return response(payload);
			}) as OpenAIFetch,
		});
		await provider.search({ query: "q", executionModel: selected.id }, new AbortController().signal, {
			model: { ...model("openai"), id: "gpt-5.6-sol" },
			modelRegistry: {
				getModels: () => [selected],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "registry-key" }),
			},
		});
		expect(body?.model).toBe(selected.id);
	});

	it("rejects failed native search calls and non-completed responses", async () => {
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response({
				status: "completed",
				output: [{ type: "web_search_call", status: "failed", action: { sources: [] } }],
			})) as OpenAIFetch,
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ kind: "http" });

		const incompleteProvider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response({ status: "cancelled", output: [] })) as OpenAIFetch,
		});
		await expect(incompleteProvider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ kind: "http" });
	});

	it("rejects a JSON array instead of a Responses envelope", async () => {
		const provider = createOpenAIProvider({ provider: "openai", fetchImpl: (async () => response([])) as OpenAIFetch });
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ kind: "malformed" });
	});

	it("rejects completed responses with no inspectable sources", async () => {
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response({ status: "completed", output: [{ type: "message", content: [] }] })) as OpenAIFetch,
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
			provider: "openai",
			kind: "malformed",
			message: expect.stringContaining("no inspectable HTTP sources"),
		});
	});

	it("accepts header-only OpenAI auth", async () => {
		let calls = 0;
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async (_input, init) => {
				calls += 1;
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer header-only");
				return response(payload);
			}) as OpenAIFetch,
		});
		const headerOnly: ProviderContext = {
			model: model(),
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, headers: { Authorization: "Bearer header-only" } }) },
		};
		await provider.search({ query: "q" }, new AbortController().signal, headerOnly);
		expect(calls).toBe(1);
	});

	it("redacts header-only authentication from provider diagnostics", async () => {
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response({ error: { message: "authorization Bearer header-only was rejected" } }, 401)) as OpenAIFetch,
		});
		const headerOnly: ProviderContext = {
			model: model(),
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, headers: { Authorization: "Bearer header-only" } }) },
		};
		await expect(provider.search({ query: "q" }, new AbortController().signal, headerOnly)).rejects.toMatchObject({
			kind: "auth",
			message: expect.not.stringContaining("header-only"),
		});
	});

	it("reports bounded, redacted SSE error diagnostics", async () => {
		const provider = createOpenAIProvider({ provider: "openai", fetchImpl: async () => response(`data: ${JSON.stringify({ type: "error", code: "unsupported_value", message: "Unsupported option; Bearer test-key" })}\n\n`) });
		let error: unknown;
		try { await provider.search(request, new AbortController().signal, context()); } catch (caught) { error = caught; }
		expect(error).toMatchObject({ kind: "http", message: expect.stringContaining("Unsupported option") });
		expect(error).toMatchObject({ message: expect.not.stringContaining("test-key") });
	});

	it("includes structured image results and preserves their source page", () => {
		const result = normalizeOpenAIResponse({
			output: [{
				type: "web_search_call",
				results: [{ type: "image_result", image_url: "https://cdn.example/image.jpg", source_website_url: "https://example.com/gallery", caption: "Example image" }],
			}],
		}, { query: "example", searchContentTypes: ["image"] }, "openai");
		expect(result.results).toEqual([{
			url: "https://cdn.example/image.jpg",
			sourcePageUrl: "https://example.com/gallery",
			title: "Example image",
			domain: "cdn.example",
			excerpt: "Example image",
			excerptKind: "provider-text",
			provider: "openai",
			searchQuery: "example",
		}]);
	});

	it("preserves citation offsets relative to the returned answer text", () => {
		const result = normalizeOpenAIResponse({
			output: [{
				type: "message",
				content: [{ type: "output_text", text: "  Fact\ncontinued  ", annotations: [{ type: "url_citation", url: "https://example.com/source", start_index: 2, end_index: 6 }] }],
			}, {
				type: "web_search_call",
				results: [{ url: "https://example.com/source", title: "Source" }],
			}],
		}, { query: "q" }, "openai");
		expect(result.answer?.text).toBe("  Fact\ncontinued  ");
		expect(result.answer?.citations[0]).toMatchObject({ startIndex: 2, endIndex: 6 });
	});

	it.each(["openai", "meta"] as const)("rebases %s citation offsets after an earlier message", provider => {
		const output = [
			{ type: "message", content: [{ type: "output_text", text: "First message. " }] },
			{ type: "message", content: [{ type: "output_text", text: "Second message.", annotations: [{ type: "url_citation", url: "https://example.com/source", start_index: 0, end_index: 5 }] }] },
		];
		const result = normalizeOpenAIResponse({ output }, { query: "q", answerMode: "auto" }, provider);
		expect(result.answer).toMatchObject({ text: "First message. Second message.", citations: [{ startIndex: 15, endIndex: 20 }] });
	});

	it("keeps citation URLs but not ambiguous multi-block or out-of-range spans", () => {
		const url = "https://example.com/source";
		const cited = { type: "output_text", text: "Second message.", annotations: [{ type: "url_citation", url, start_index: 0, end_index: 5 }] };
		for (const content of [
			[{ type: "output_text", text: "First part. " }, cited],
			[{ ...cited, annotations: [{ ...cited.annotations[0], end_index: 600 }] }],
		]) {
			const result = normalizeOpenAIResponse({ output: [{ type: "message", content }] }, { query: "q", answerMode: "auto" });
			expect(result.answer?.citations).toEqual([{ url }]);
		}
	});

	it("sends allowed and blocked domain filters to native search", async () => {
		let body: Record<string, unknown> | undefined;
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return response(payload);
			}) as OpenAIFetch,
		});
		await provider.search({ query: "q", domains: { include: ["allowed.example"], exclude: ["blocked.example"] } }, new AbortController().signal, context());
		expect(body?.tools).toEqual([{ type: "web_search", filters: { allowed_domains: ["allowed.example"], blocked_domains: ["blocked.example"] } }]);
	});

	it("maps native context, token, location, and content controls into the tool", () => {
		const plan = buildOpenAIRequest({
			query: "q",
			searchContextSize: "high",
			returnTokenBudget: "unlimited",
			externalWebAccess: false,
			userLocation: { type: "approximate", country: "us", city: "Austin" },
			searchContentTypes: ["text", "image"],
			imageSettings: { maxResults: 3, caption: true },
		}, "openai");
		expect(plan.body.tools).toEqual([{
			type: "web_search",
			search_context_size: "high",
			return_token_budget: "unlimited",
			external_web_access: false,
			user_location: { type: "approximate", country: "US", city: "Austin" },
			search_content_types: ["text", "image"],
			image_settings: { max_results: 3, caption: true },
		}]);
		expect(plan.body.include).toEqual(["web_search_call.action.sources", "web_search_call.results"]);
		expect(plan.appliedOptions).toEqual(expect.arrayContaining(["searchContextSize", "returnTokenBudget", "externalWebAccess", "userLocation", "searchContentTypes", "imageSettings"]));
	});

	it("rejects unsupported hard date and social constraints", () => {
		expect(() => buildOpenAIRequest({ query: "q", dateRange: { from: "2026-01-01" } }, "openai")).toThrow(/exact date-range/);
		expect(() => buildOpenAIRequest({ query: "q", social: { includeHandles: ["xai"] } }, "openai")).toThrow(/social\/X/);
	});

	it("classifies cancellation during HTTP error diagnostics without losing response metadata", async () => {
		for (const status of [401, 429, 503]) {
			let reading!: () => void;
			const started = new Promise<void>(resolve => { reading = resolve; });
			let canceled = false;
			const stream = new ReadableStream<Uint8Array>({
				pull() { reading(); },
				cancel() { canceled = true; },
			}, { highWaterMark: 0 });
			const provider = createOpenAIProvider({
				provider: "openai",
				fetchImpl: async () => new Response(stream, { status, headers: {
					"x-request-id": "cancel-id", "retry-after": "2", "x-ratelimit-remaining": "4",
				} }),
			});
			const controller = new AbortController();
			const pending = provider.search({ query: "q" }, controller.signal, context()).catch((error: unknown) => error);
			await started;
			controller.abort(new Error("private abort reason"));
			expect(await pending).toMatchObject({
				provider: "openai", kind: "canceled", message: "Search canceled", retryable: false, fallbackSafe: false,
				status, requestId: "cancel-id", retryAfterMs: 2_000, rateLimits: { windows: [{ remaining: 4 }] },
			});
			expect(canceled).toBe(true);
			expect(stream.locked).toBe(false);
		}
	});

	it("preserves success rate-limit metadata and failure request IDs", async () => {
		const successful = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response(payload, 200, {
				"content-type": "application/json",
				"x-request-id": "header-id",
				"x-ratelimit-limit": "10",
				"x-ratelimit-remaining": "9",
				"x-ratelimit-reset": "60",
			})) as OpenAIFetch,
		});
		const result = await successful.search({ query: "q" }, new AbortController().signal, context());
		expect(result.requestId).toBe("resp-123");
		expect(result.usage?.rateLimits?.windows[0]).toMatchObject({ limit: 10, remaining: 9, resetAfterMs: 60_000 });

		const incomplete = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response({ status: "incomplete", output: [] }, 200, {
				"content-type": "application/json",
				"x-request-id": "incomplete-id",
				"retry-after": "2",
			})) as OpenAIFetch,
		});
		await expect(incomplete.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
			kind: "http",
			requestId: "incomplete-id",
			retryAfterMs: 2_000,
		});
	});

	it("maps auth, rate-limit, and transient HTTP failures with retry metadata", async () => {
		for (const [status, kind] of [[401, "auth"], [429, "rateLimit"], [503, "http"]] as const) {
			const provider = createOpenAIProvider({
				provider: "openai",
				fetchImpl: (async () => response({ error: "not exposed" }, status, {
					"content-type": "application/json",
					"x-request-id": "req-1",
					"retry-after": "2",
				})) as OpenAIFetch,
			});
			await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
				provider: "openai",
				kind,
				status,
				requestId: "req-1",
				retryAfterMs: 2_000,
			});
		}
	});

	it("includes bounded provider diagnostics for HTTP failures", async () => {
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response({ error: { type: "invalid_request_error", code: "unsupported_model", message: "model is not enabled" } }, 400)) as OpenAIFetch,
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
			kind: "badRequest",
			message: expect.stringContaining("unsupported_model: invalid_request_error: model is not enabled"),
		});
	});

	it("cancels an oversized HTTP error body before reporting the provider failure", async () => {
		let canceled = false;
		let reads = 0;
		const chunks = [new TextEncoder().encode("x".repeat(64 * 1024)), new TextEncoder().encode("unread tail")];
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				const chunk = chunks[reads++];
				if (chunk === undefined) controller.close();
				else controller.enqueue(chunk);
			},
			cancel() { canceled = true; },
		}, { highWaterMark: 0 });
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: async () => new Response(stream, { status: 401 }),
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ kind: "auth", status: 401 });
		expect(reads).toBe(1);
		expect(canceled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	it("requires an OpenAI Responses model rather than a completions model", async () => {
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response(payload)) as OpenAIFetch,
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, {
			model: model("openai", "openai-completions"),
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }) },
		})).rejects.toMatchObject({ provider: "openai", kind: "unsupported" });
	});

	it("does not use a fallback when active OpenAI auth is unavailable", async () => {
		let calls = 0;
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => {
				calls += 1;
				return response(payload);
			}) as OpenAIFetch,
		});
		const noAuth: ProviderContext = {
			model: model(),
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false, error: "not configured" }) },
		};
		await expect(provider.search({ query: "q" }, new AbortController().signal, noAuth)).rejects.toMatchObject({ kind: "auth" });
		expect(calls).toBe(0);
	});

	it("decodes split UTF-8 SSE at the exact byte limit and rejects overflow", async () => {
		const completion = {
			type: "response.completed",
			response: {
				...payload,
				output: [payload.output[1], {
					type: "message",
					content: [{
						type: "output_text", text: "Café 🌍",
						annotations: [{ type: "url_citation", url: "https://typescriptlang.org/docs" }],
					}],
				}],
			},
		};
		const body = `data: ${JSON.stringify(completion)}\n\n`;
		const bytes = new TextEncoder().encode(body);
		for (const [limit, contentLength] of [[bytes.length, undefined], [bytes.length - 1, undefined], [bytes.length - 1, "1"]] as const) {
			let canceled = false;
			let offset = 0;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (offset === bytes.length) controller.close();
					else {
						controller.enqueue(bytes.subarray(offset, offset + 1));
						offset += 1;
					}
				},
				cancel() { canceled = true; },
			}, { highWaterMark: 0 });
			const provider = createOpenAIProvider({
				provider: "openai",
				maxResponseBytes: limit,
				fetchImpl: async () => new Response(stream, { headers: {
					"content-type": "text/event-stream",
					"x-request-id": "bounded-id",
					"retry-after": "2",
					...(contentLength === undefined ? {} : { "content-length": contentLength }),
				} }),
			});
			const pending = provider.search({ query: "q" }, new AbortController().signal, context());
			if (limit === bytes.length) {
				expect((await pending).answer?.text).toBe("Café 🌍");
			} else {
				await expect(pending).rejects.toMatchObject({
					provider: "openai", kind: "malformed", retryable: false,
					message: "OpenAI web search response exceeded the response-size limit",
					requestId: "bounded-id", retryAfterMs: 2_000,
				});
				expect(canceled).toBe(true);
			}
			expect(stream.locked).toBe(false);
		}
	});

	it("rejects an oversized Content-Length without reading the body", async () => {
		let reads = 0;
		let canceled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull() { reads += 1; throw new Error("must not read"); },
			cancel() { canceled = true; },
		}, { highWaterMark: 0 });
		const provider = createOpenAIProvider({
			provider: "openai", maxResponseBytes: 10,
			fetchImpl: async () => new Response(stream, { headers: { "content-length": "11", "x-request-id": "large-id" } }),
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
			kind: "malformed", retryable: false, requestId: "large-id",
		});
		expect(reads).toBe(0);
		expect(canceled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	it("classifies abort during a pending success read as canceled, not truncated SSE", async () => {
		let reading!: () => void;
		const started = new Promise<void>((resolve) => { reading = resolve; });
		let canceled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull() { reading(); },
			cancel() { canceled = true; },
		}, { highWaterMark: 0 });
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: async () => new Response(stream, { headers: { "x-request-id": "cancel-id" } }),
		});
		const controller = new AbortController();
		const pending = provider.search({ query: "q" }, controller.signal, context());
		await started;
		controller.abort(new Error("private abort reason"));
		await expect(pending).rejects.toMatchObject({
			provider: "openai", kind: "canceled", retryable: false,
			message: "Search canceled", requestId: "cancel-id",
		});
		expect(canceled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	it("classifies a broken success stream as a retryable network failure", async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
				queueMicrotask(() => controller.error(new Error("socket closed")));
			},
		});
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "stream-id" } })) as OpenAIFetch,
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({
			provider: "openai",
			kind: "network",
			retryable: true,
			requestId: "stream-id",
		});
	});

	it("maps stream cancellation to a canceled provider error", async () => {
		let startedResolve!: () => void;
		const started = new Promise<void>((resolve) => { startedResolve = resolve; });
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
				startedResolve();
			},
		});
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })) as OpenAIFetch,
		});
		const controller = new AbortController();
		const pending = provider.search({ query: "q" }, controller.signal, context());
		await started;
		controller.abort();
		await expect(pending).rejects.toMatchObject({ provider: "openai", kind: "canceled" });
	});

	it("accepts LF and CRLF completion events without a trailing blank line", async () => {
		const item = { type: "web_search_call", action: { sources: [{ url: "https://example.com", title: "Example" }] } };
		const lf = [
			`data: ${JSON.stringify({ type: "response.output_item.done", item })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}`,
		].join("\n\n");
		const crlf = lf.replaceAll("\n", "\r\n");
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async (_input, init) => response(String(init?.body).includes("crlf-marker") ? crlf : lf, 200, { "content-type": "text/event-stream" })) as OpenAIFetch,
		});
		const [first, second] = await Promise.all([
			provider.search({ query: "q" }, new AbortController().signal, context()),
			provider.search({ query: "crlf-marker" }, new AbortController().signal, context()),
		]);
		expect(first.results).toHaveLength(1);
		expect(second.results).toHaveLength(1);
	});

	it("rejects a stream that ends before completion", async () => {
		const item = { type: "web_search_call", action: { sources: [{ url: "https://example.com" }] } };
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async () => response(`data: ${JSON.stringify({ type: "response.output_item.done", item })}`, 200, { "content-type": "text/event-stream" })) as OpenAIFetch,
		});
		await expect(provider.search({ query: "q" }, new AbortController().signal, context())).rejects.toMatchObject({ provider: "openai", kind: "malformed", retryable: true });
	});
});

describe("resolved endpoint", () => {
	it("uses keyless auth routing and explicit authorization instead of catalog headers", async () => {
		for (const authorization of ["Bearer workload", null] as const) {
			let calls = 0;
			const provider = createOpenAIProvider({
				provider: "openai",
				fetchImpl: async (input, init) => {
					calls += 1;
					expect(String(input)).toBe("https://workload.example/v1/responses");
					const headers = new Headers(init?.headers);
					expect(headers.get("authorization")).toBe(authorization);
					expect(headers.get("x-disabled")).toBeNull();
					return response(payload);
				},
			});
			const pending = provider.search(request, new AbortController().signal, {
				model: { ...model(), headers: { authorization: "Bearer catalog", "x-disabled": "default" } },
				modelRegistry: { getApiKeyAndHeaders: async () => ({
					ok: true, baseUrl: "https://workload.example/v1",
					headers: { Authorization: authorization, "x-disabled": null }, env: { IDENTITY: "workload" },
				}) },
			});
			if (authorization === null) {
				await expect(pending).rejects.toMatchObject({ kind: "auth", fallbackSafe: true });
				expect(calls).toBe(0);
			} else {
				await pending;
				expect(calls).toBe(1);
			}
		}
	});

	it("stops on a thrown resolver failure rather than trying a lower-ranked model", async () => {
		const calls: string[] = [];
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: async () => { throw new Error("must not fetch"); },
		});
		await expect(provider.search(request, new AbortController().signal, {
			model: model(),
			modelRegistry: {
				getModels: () => [{ ...model(), id: "gpt-5.6-luna" }],
				getApiKeyAndHeaders: async (selected) => { calls.push(selected.id); throw new Error("resolver failed"); },
			},
		})).rejects.toMatchObject({ kind: "auth", message: "Pi model authentication could not be resolved", fallbackSafe: true });
		expect(calls).toEqual(["gpt-5.6-luna"]);
	});

	it("uses the auth-resolved base URL over the catalog base URL", async () => {
		let seenUrl: string | undefined;
		const provider = createOpenAIProvider({
			provider: "openai",
			fetchImpl: (async (input) => {
				seenUrl = String(input);
				return response(payload);
			}) as OpenAIFetch,
		});
		await provider.search(request, new AbortController().signal, {
			model: model(),
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", baseUrl: "https://resolved.invalid/v1" }),
			},
		});
		expect(seenUrl).toContain("https://resolved.invalid/v1");
		expect(seenUrl).not.toContain("api.openai.com");
	});
});
