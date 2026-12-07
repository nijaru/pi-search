import type {
	Provider,
	ProviderCapabilities,
	ProviderContext,
	ProviderModel,
	ProviderProfile,
	SearchRequest,
	SearchResponse,
	SearchAnswer,
	SearchCitation,
	SearchResult,
	SearchWarning,
} from "./contracts";
import { createProviderError, isProviderError } from "./errors";
import { cancelResponseBody } from "./http";
import { executeGroundedSearch, type GroundingPlan } from "./grounding";
import { httpSource, objectValue, optionalString, type SearchHttpFetch } from "./provider-http";
import { hasExplicitHeader, modelAuthHeaders, type ModelExecution } from "./model-selection";
import { validateSearchRequest } from "./search";
import { MAX_SEARCH_ANSWER_LENGTH } from "./search-cleanup";

export const GEMINI_GENERATE_CONTENT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_GEMINI_RESPONSE_BYTES = 4 * 1024 * 1024;
const GEMINI_GROUNDING_REDIRECT_HOST = "vertexaisearch.cloud.google.com";
const GEMINI_GROUNDING_REDIRECT_TIMEOUT_MS = 5_000;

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
	try {
		const response = await fetchImpl(url, { method: "HEAD", redirect: "manual", signal });
		const location = response.headers.get("location");
		await cancelResponseBody(response);
		if (response.status < 300 || response.status >= 400 || !location?.trim()) return url;
		const target = httpSource(new URL(location, url).toString(), "gemini");
		return target?.url ?? url;
	} catch {
		return url;
	}
}

async function resolveGroundingUrls(
	urls: ReadonlySet<string>,
	resolved: Map<string, string>,
	signal: AbortSignal,
	fetchImpl: SearchHttpFetch,
	resolveBy: number,
): Promise<void> {
	const checkCanceled = () => {
		if (signal.aborted) throw createProviderError({ provider: "gemini", kind: "canceled", message: "Search canceled", retryable: false });
	};
	checkCanceled();
	const remainingMs = resolveBy - Date.now();
	if (urls.size === 0 || remainingMs < 1) return;

	const controller = new AbortController();
	const stop = () => controller.abort();
	const stopped = new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
	const timeoutId = setTimeout(stop, remainingMs);
	signal.addEventListener("abort", stop, { once: true });
	try {
		const pending = urls.values();
		const probes = Promise.all(Array.from({ length: Math.min(4, urls.size) }, async () => {
			for (const url of pending) {
				if (controller.signal.aborted || Date.now() >= resolveBy) break;
				const target = await resolveGroundingUrl(url, controller.signal, fetchImpl);
				if (!controller.signal.aborted) resolved.set(url, target);
			}
		}));
		await Promise.race([probes, stopped]);
		checkCanceled();
	} finally {
		clearTimeout(timeoutId);
		signal.removeEventListener("abort", stop);
	}
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

interface AnswerPart {
	readonly text: string;
	readonly offset: number;
	byteOffsets?: Map<number, number>;
}

/** Gemini segments use byte offsets within an original part, not JS string indices. */
function citationRange(value: unknown, parts: ReadonlyMap<number, AnswerPart>): Pick<SearchCitation, "startIndex" | "endIndex"> {
	const segment = optionalRecord(value);
	if (segment === undefined) return {};
	const { partIndex = 0, startIndex = 0, endIndex } = segment;
	if (typeof partIndex !== "number" || typeof startIndex !== "number" || typeof endIndex !== "number") return {};
	const part = parts.get(partIndex);
	if (part === undefined) return {};
	if (part.byteOffsets === undefined) {
		const offsets = new Map([[0, part.offset]]);
		let bytes = 0;
		let offset = part.offset;
		for (const char of part.text) {
			bytes += Buffer.byteLength(char);
			offset += char.length;
			offsets.set(bytes, offset);
		}
		part.byteOffsets = offsets;
	}
	const start = part.byteOffsets.get(startIndex);
	const end = part.byteOffsets.get(endIndex);
	return start !== undefined && end !== undefined && end > start ? { startIndex: start, endIndex: end } : {};
}

function reportedUsage(root: Record<string, unknown>) {
	// Google's query list is attribution metadata, not a count of billed searches.
	const queries = new Set<string>();
	if (Array.isArray(root.candidates)) {
		for (const value of root.candidates) {
			const grounding = optionalRecord(optionalRecord(value)?.groundingMetadata);
			if (!Array.isArray(grounding?.webSearchQueries)) continue;
			for (const query of grounding.webSearchQueries) if (typeof query === "string" && query.trim()) queries.add(query.trim());
		}
	}
	const searchQueries = queries.size;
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

async function normalizeGeminiResponse(payload: unknown, request: SearchRequest, signal: AbortSignal, fetchImpl: SearchHttpFetch, deadline?: number): Promise<SearchResponse> {
	const root = objectValue(payload, "response", "gemini");
	// Share one optional lookup budget across candidates and leave time for returning the usable evidence.
	const now = Date.now();
	const resolveBy = now + Math.min(GEMINI_GROUNDING_REDIRECT_TIMEOUT_MS, deadline === undefined ? Infinity : (deadline - now) / 2);
	try {
		return await normalizeGeminiEvidence(root, request, signal, fetchImpl, resolveBy);
	} catch (error) {
		if (!isProviderError(error)) throw error;
		throw createProviderError({ ...error, message: error.message, requestId: optionalString(root.responseId, 500), usage: reportedUsage(root), fallbackSafe: false, cause: error });
	}
}

async function normalizeGeminiEvidence(root: Record<string, unknown>, normalized: SearchRequest, signal: AbortSignal, fetchImpl: SearchHttpFetch, resolveBy: number): Promise<SearchResponse> {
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
	const maxResults = normalized.maxResults ?? 10;
	const warnings: SearchWarning[] = [];
	if (root.usageMetadata !== undefined && optionalRecord(root.usageMetadata) === undefined) {
		warnings.push({ code: "partial-results", message: "Gemini returned malformed token usage metadata" });
	}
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
		const answerParts = new Map<number, AnswerPart>();
		let answerText = "";
		let answerTruncated = false;
		const content = optionalRecord(candidate.content);
		if (candidate.content !== undefined && content === undefined) discarded += 1;
		if (content !== undefined) {
			const parts = content.parts;
			if (Array.isArray(parts)) {
				for (const [index, value] of parts.entries()) {
					const part = optionalRecord(value);
					if (part === undefined || (part.text !== undefined && typeof part.text !== "string")) discarded += 1;
					else if (!answerTruncated && normalized.answerMode !== "evidence" && answer === undefined && part.thought !== true && typeof part.text === "string") {
						let text = part.text.slice(0, MAX_SEARCH_ANSWER_LENGTH - answerText.length);
						if (text.length < part.text.length) {
							answerTruncated = true;
							// Do not leave half a surrogate pair at the end of the answer.
							text = text.replace(/[\uD800-\uDBFF]$/u, "");
						}
						if (text) answerParts.set(index, { text, offset: answerText.length });
						answerText += text;
					}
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
		await resolveGroundingUrls(pending, redirectTargets, signal, fetchImpl, resolveBy);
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
		if (answerText.trim() && Array.isArray(grounding.groundingSupports)) {
			const cited = new Map<string, SearchCitation>();
			for (const value of grounding.groundingSupports) {
				const support = optionalRecord(value);
				const indices = support?.groundingChunkIndices;
				if (!Array.isArray(indices)) continue;
				const range = citationRange(support?.segment, answerParts);
				// After clipping, a link without a range in the retained text is evidence only.
				if (answerTruncated && range.endIndex === undefined) continue;
				for (const index of indices) {
					if (typeof index !== "number" || !Number.isInteger(index) || index < 0) continue;
					const url = chunkUrls[index];
					const result = url === undefined ? undefined : results.get(url);
					if (result === undefined) continue;
					const existing = cited.get(result.url);
					if (existing === undefined || (existing.startIndex === undefined && range.startIndex !== undefined)) {
						cited.set(result.url, { url: result.url, title: result.title, ...range });
					}
				}
			}
			if (cited.size > 0) {
				answer = { text: answerText, contentTrust: "untrusted", provider: "gemini", citations: [...cited.values()] };
				if (answerTruncated) warnings.push({ code: "partial-results", message: `Gemini answer was truncated to ${MAX_SEARCH_ANSWER_LENGTH} characters` });
			}
		}
	}
	if (results.size === 0) {
		throw createProviderError({ provider: "gemini", kind: "malformed", message: "Gemini returned no parseable grounding URLs", retryable: false });
	}
	if (discarded > 0) warnings.push({ code: "partial-results", message: `Gemini discarded ${discarded} malformed grounding entr${discarded === 1 ? "y" : "ies"}` });
	const usageDetails = reportedUsage(root);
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
			normalize: (payload, current, grounding) => normalizeGeminiResponse(payload, current, grounding.signal, this.fetchImpl, context.deadline),
		});
	}
}

export function createGeminiProvider(options: GeminiAdapterOptions = {}): GeminiProvider {
	return new GeminiProvider(options);
}
