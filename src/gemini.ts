import type {
	Provider,
	ProviderCapabilities,
	ProviderContext,
	ProviderModel,
	ProviderProfile,
	SearchRequest,
	SearchResponse,
	SearchAnswer,
	SearchResult,
	SearchWarning,
} from "./contracts";
import { createProviderError, isProviderError } from "./errors";
import { cancelResponseBody } from "./http";
import { executeGroundedSearch, type GroundingPlan } from "./grounding";
import { httpSource, objectValue, optionalString, type SearchHttpFetch } from "./provider-http";
import { hasExplicitHeader, modelAuthHeaders, type ModelExecution } from "./model-selection";
import { validateSearchRequest } from "./search";

export const GEMINI_GENERATE_CONTENT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_GEMINI_RESPONSE_BYTES = 4 * 1024 * 1024;
const GEMINI_GROUNDING_REDIRECT_HOST = "vertexaisearch.cloud.google.com";
const GEMINI_GROUNDING_REDIRECT_TIMEOUT_MS = 5_000;
const MAX_GEMINI_ANSWER_LENGTH = 8_000;

export interface GeminiAdapterOptions {
	readonly endpoint?: string;
	readonly fetchImpl?: SearchHttpFetch;
	readonly maxResponseBytes?: number;
}

const capabilities: ProviderCapabilities = {
	freshness: true,
	semantic: true,
	nativeGrounding: true,
};

const profile: ProviderProfile = {
	auth: "modelRegistry",
	costModel: "usage-based",
};

export function buildGeminiRequest(request: SearchRequest): GroundingPlan {
	const normalized = validateSearchRequest(request);
	if (normalized.domains?.include?.length || normalized.domains?.exclude?.length) {
		throw createProviderError({ provider: "gemini", kind: "unsupported", message: "Gemini grounding does not expose hard domain filters", retryable: false });
	}
	if (normalized.dateRange !== undefined || normalized.social !== undefined) {
		throw createProviderError({ provider: "gemini", kind: "unsupported", message: "Gemini grounding does not expose exact date-range or dedicated social/X constraints", retryable: false });
	}
	const warnings: SearchWarning[] = [];
	if (normalized.mode === "keyword") {
		warnings.push({ code: "unsupported-option", option: "mode", message: "Gemini grounding uses semantic retrieval rather than keyword-only ranking" });
	}
	if (normalized.mode === "fresh") {
		warnings.push({ code: "unsupported-option", option: "mode", message: "Gemini grounding can use current sources but does not guarantee a freshness-only ranking" });
	}
	return {
		body: {
			contents: [{ role: "user", parts: [{ text: normalized.mode === "fresh" ? `Prefer current sources. ${normalized.query}` : normalized.query }] }],
			tools: [{ google_search: {} }],
		},
		appliedOptions: ["maxResults", "mode"],
		warnings,
	};
}

function isGroundingRedirectUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.origin === `https://${GEMINI_GROUNDING_REDIRECT_HOST}` && parsed.pathname.startsWith("/grounding-api-redirect/");
	} catch {
		return false;
	}
}

function endpointFor(model: ProviderModel, override?: string): string {
	const base = (override ?? (model.baseUrl.trim().length > 0 ? model.baseUrl : GEMINI_GENERATE_CONTENT_ENDPOINT)).replace(/\/+$/, "");
	if (base.endsWith(":generateContent")) return base;
	return `${base}/models/${encodeURIComponent(model.id)}:generateContent`;
}

function authHeaders(execution: ModelExecution): Readonly<Record<string, string>> {
	const headers = modelAuthHeaders(execution, { bearerApiKey: false });
	// An explicit x-goog-api-key (value or null deletion) wins over a derived key.
	if (
		execution.auth.apiKey !== undefined &&
		execution.auth.apiKey.trim().length > 0 &&
		!hasExplicitHeader([execution.model.headers, execution.auth.headers], "x-goog-api-key")
	) {
		headers.set("x-goog-api-key", execution.auth.apiKey);
	}
	if (!headers.get("x-goog-api-key")?.trim() && !headers.get("authorization")?.trim()) {
		throw createProviderError({ provider: "gemini", kind: "auth", fallbackSafe: true, message: "Gemini authentication returned no usable API key or authorization header", retryable: false });
	}
	return Object.fromEntries(headers.entries());
}

async function resolveGroundingUrl(url: string, signal: AbortSignal, fetchImpl: SearchHttpFetch): Promise<string> {
	if (signal.aborted) throw createProviderError({ provider: "gemini", kind: "canceled", message: "Search canceled", retryable: false });
	const controller = new AbortController();
	const onAbort = () => controller.abort(signal.reason);
	const timeoutId = setTimeout(() => controller.abort(new DOMException("Gemini grounding URL resolution timed out", "TimeoutError")), GEMINI_GROUNDING_REDIRECT_TIMEOUT_MS);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await fetchImpl(url, { method: "HEAD", redirect: "manual", signal: controller.signal });
		const location = response.headers.get("location");
		await cancelResponseBody(response);
		if (response.status < 300 || response.status >= 400 || !location?.trim()) return url;
		const target = httpSource(new URL(location, url).toString(), "gemini");
		return target?.url ?? url;
	} catch (error) {
		if (signal.aborted) throw createProviderError({ provider: "gemini", kind: "canceled", message: "Search canceled", retryable: false, cause: error });
		return url;
	} finally {
		clearTimeout(timeoutId);
		signal.removeEventListener("abort", onAbort);
	}
}

async function resolveGroundingUrls(
	urls: ReadonlySet<string>,
	resolved: Map<string, string>,
	signal: AbortSignal,
	fetchImpl: SearchHttpFetch,
): Promise<void> {
	const pending = urls.values();
	await Promise.all(Array.from({ length: Math.min(4, urls.size) }, async () => {
		for (const url of pending) resolved.set(url, await resolveGroundingUrl(url, signal, fetchImpl));
	}));
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function reportedUsage(root: Record<string, unknown>, searchQueries = 0) {
	const usage = optionalRecord(root.usageMetadata);
	const clean = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
	const inputTokens = clean(usage?.promptTokenCount);
	const outputTokens = clean(usage?.candidatesTokenCount);
	const totalTokens = clean(usage?.totalTokenCount);
	if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && searchQueries === 0) return undefined;
	return {
		...(inputTokens === undefined ? {} : { inputTokens }),
		...(outputTokens === undefined ? {} : { outputTokens }),
		...(totalTokens === undefined ? {} : { totalTokens }),
		...(searchQueries === 0 ? {} : { searchQueries }),
	};
}

async function normalizeGeminiResponse(payload: unknown, request: SearchRequest, signal: AbortSignal, fetchImpl: SearchHttpFetch): Promise<SearchResponse> {
	const root = objectValue(payload, "response", "gemini");
	try {
		return await normalizeGeminiEvidence(root, request, signal, fetchImpl);
	} catch (error) {
		if (!isProviderError(error)) throw error;
		throw createProviderError({ ...error, message: error.message, requestId: optionalString(root.responseId, 500), usage: reportedUsage(root), fallbackSafe: false, cause: error });
	}
}

async function normalizeGeminiEvidence(root: Record<string, unknown>, normalized: SearchRequest, signal: AbortSignal, fetchImpl: SearchHttpFetch): Promise<SearchResponse> {
	if (root.usageMetadata !== undefined) objectValue(root.usageMetadata, "usageMetadata", "gemini");
	const promptFeedback = root.promptFeedback;
	if (promptFeedback !== undefined) {
		const feedback = objectValue(promptFeedback, "promptFeedback", "gemini");
		const blockReason = optionalString(feedback.blockReason);
		if (blockReason !== undefined) {
			throw createProviderError({ provider: "gemini", kind: "http", message: `Gemini grounding was blocked (${blockReason})`, retryable: false });
		}
	}
	if (!Array.isArray(root.candidates)) {
		throw createProviderError({ provider: "gemini", kind: "malformed", message: "Gemini returned no candidates array", retryable: false });
	}
	const results = new Map<string, SearchResult>();
	let answer: SearchAnswer | undefined;
	const groundingQueries = new Set<string>();
	const maxResults = normalized.maxResults ?? 10;
	const warnings: SearchWarning[] = [];
	let discarded = 0;
	const redirectTargets = new Map<string, string>();
	for (const candidateValue of root.candidates) {
		const candidate = optionalRecord(candidateValue);
		if (candidate === undefined) {
			discarded += 1;
			continue;
		}
		const finishReason = optionalString(candidate.finishReason);
		if (finishReason !== undefined && finishReason !== "STOP" && finishReason !== "UNSPECIFIED") {
			warnings.push({ code: "partial-results", message: `Gemini grounding candidate finished with ${finishReason}` });
		}
		const answerParts: string[] = [];
		const content = optionalRecord(candidate.content);
		if (candidate.content !== undefined && content === undefined) discarded += 1;
		if (content !== undefined) {
			const parts = content.parts;
			if (Array.isArray(parts)) {
				for (const value of parts) {
					const part = optionalRecord(value);
					if (part === undefined || (part.text !== undefined && typeof part.text !== "string")) discarded += 1;
					else if (normalized.answerMode !== "evidence" && answer === undefined && part.thought !== true && typeof part.text === "string") answerParts.push(part.text);
				}
			} else if (parts !== undefined) discarded += 1;
		}
		const metadata = candidate.groundingMetadata;
		if (metadata === undefined) continue;
		const grounding = optionalRecord(metadata);
		if (grounding === undefined) {
			discarded += 1;
			continue;
		}
		if (Array.isArray(grounding.webSearchQueries)) {
			for (const query of grounding.webSearchQueries) if (typeof query === "string" && query.trim().length > 0) groundingQueries.add(query.trim());
		}
		if (!Array.isArray(grounding.groundingChunks)) {
			if (grounding.groundingChunks !== undefined) discarded += 1;
			continue;
		}
		const pending = new Set<string>();
		// Preserve chunk indices for citations, even for invalid or non-web chunks.
		const chunks = grounding.groundingChunks.map((value) => {
			const chunk = optionalRecord(value);
			const source = optionalRecord(chunk?.web);
			const parsed = source === undefined ? undefined : httpSource(source.uri ?? source.url, "gemini");
			if (parsed === undefined) {
				if (chunk === undefined || chunk.web !== undefined) discarded += 1;
				return undefined;
			}
			if (redirectTargets.size + pending.size < maxResults && !redirectTargets.has(parsed.url) && isGroundingRedirectUrl(parsed.url)) {
				pending.add(parsed.url);
			}
			return { ...parsed, title: optionalString(source?.title, 500) };
		});
		// Count distinct probes across the response, not occurrences of the same URL.
		await resolveGroundingUrls(pending, redirectTargets, signal, fetchImpl);
		const chunkUrls = chunks.map((chunk) => {
			if (chunk === undefined) return undefined;
			const target = redirectTargets.get(chunk.url);
			const canonical = target === undefined || target === chunk.url ? chunk : httpSource(target, "gemini") ?? chunk;
			if (results.size < maxResults && !results.has(canonical.url)) {
				results.set(canonical.url, {
					url: canonical.url,
					...(canonical.url === chunk.url ? {} : { sourceUrl: chunk.url }),
					title: chunk.title,
					domain: canonical.domain,
					provider: "gemini",
					searchQuery: normalized.query,
				});
			}
			return canonical.url;
		});
		// Candidates are alternative answers. Cite one candidate, never a blend.
		if (answerParts.length > 0 && Array.isArray(grounding.groundingSupports)) {
			const cited = new Map<string, SearchResult>();
			for (const support of grounding.groundingSupports) {
				const indices = optionalRecord(support)?.groundingChunkIndices;
				if (!Array.isArray(indices)) continue;
				for (const index of indices) {
					if (typeof index !== "number" || !Number.isInteger(index) || index < 0) continue;
					const url = chunkUrls[index];
					const result = url === undefined ? undefined : results.get(url);
					if (result !== undefined) cited.set(result.url, result);
				}
			}
			const text = answerParts.join(" ").replace(/\s+/g, " ").trim().slice(0, MAX_GEMINI_ANSWER_LENGTH);
			if (text.length > 0 && cited.size > 0) {
				answer = { text, contentTrust: "untrusted", provider: "gemini", citations: [...cited.values()].map(({ url, title }) => ({ url, title })) };
			}
		}
	}
	if (results.size === 0) {
		throw createProviderError({ provider: "gemini", kind: "malformed", message: "Gemini returned no parseable grounding URLs", retryable: false });
	}
	if (discarded > 0) warnings.push({ code: "partial-results", message: `Gemini discarded ${discarded} malformed grounding entr${discarded === 1 ? "y" : "ies"}` });
	// Google's query list is attribution metadata, not a count of billed searches.
	const usageDetails = reportedUsage(root, groundingQueries.size);
	return {
		query: normalized.query,
		results: [...results.values()],
		...(answer === undefined ? {} : { answer }),
		provider: "gemini",
		...(optionalString(root.responseId, 500) === undefined ? {} : { requestId: optionalString(root.responseId, 500) }),
		appliedOptions: [],
		warnings,
		...(usageDetails === undefined ? {} : { usage: usageDetails }),
	};
}

export class GeminiProvider implements Provider {
	readonly id = "gemini" as const;
	readonly capabilities = capabilities;
	readonly profile = profile;
	private readonly endpoint?: string;
	private readonly fetchImpl: SearchHttpFetch;
	private readonly maxResponseBytes: number;

	constructor(options: GeminiAdapterOptions = {}) {
		this.endpoint = options.endpoint;
		this.fetchImpl = options.fetchImpl ?? (fetch as SearchHttpFetch);
		this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_GEMINI_RESPONSE_BYTES;
	}

	async search(request: SearchRequest, signal: AbortSignal, context: ProviderContext): Promise<SearchResponse> {
		const normalized = validateSearchRequest(request);
		const plan = buildGeminiRequest(normalized);
		return executeGroundedSearch({
			provider: this.id,
			request: normalized,
			signal,
			context,
			fetchImpl: this.fetchImpl,
			maxResponseBytes: this.maxResponseBytes,
			// Gemini addresses the model in the URL, not the body.
			includeModel: false,
			endpointFor: (model) => endpointFor(model, this.endpoint),
			headersFor: authHeaders,
			plan,
			normalize: (payload, current, grounding) => normalizeGeminiResponse(payload, current, grounding.signal, this.fetchImpl),
		});
	}
}

export function createGeminiProvider(options: GeminiAdapterOptions = {}): GeminiProvider {
	return new GeminiProvider(options);
}
