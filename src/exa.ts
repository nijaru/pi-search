import type {
	Provider,
	ProviderCapabilities,
	ProviderContext,
	ProviderProfile,
	ProviderRateLimitInfo,
	SearchExcerpt,
	SearchOption,
	SearchRequest,
	SearchResponse,
	SearchResult,
	SearchWarning,
} from "./contracts";
import { createProviderError, isProviderError } from "./errors";
import { postJson, requireApiKey, httpSource, objectValue, optionalString, optionalTimestamp, type SearchHttpFetch } from "./provider-http";
import { validateSearchRequest } from "./search";

export const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
export const DEFAULT_EXA_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Current published cost for one standard search returning up to 10 results. */
export const EXA_ESTIMATED_SEARCH_COST_USD = 0.004;

export type ExaProduct = "lite" | "auto";

export interface ExaAdapterOptions {
	readonly product?: ExaProduct;
	readonly apiKey?: string;
	readonly endpoint?: string;
	readonly fetchImpl?: SearchHttpFetch;
	readonly maxResponseBytes?: number;
}

const capabilities: ProviderCapabilities = {
	keyword: true,
	freshness: true,
	semantic: true,
	excerpts: true,
	domainFilter: true,
	dateFilter: true,
};

function domainQuery(request: SearchRequest): Record<string, unknown> {
	return {
		...(request.domains?.include === undefined ? {} : { includeDomains: [...request.domains.include] }),
		...(request.domains?.exclude === undefined ? {} : { excludeDomains: [...request.domains.exclude] }),
	};
}

function exaDate(value: string, endOfDay: boolean): string {
	if (value.includes("T")) return value;
	return `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`;
}

export interface ExaRequestPlan {
	readonly body: Record<string, unknown>;
	readonly appliedOptions: readonly SearchOption[];
	readonly warnings: readonly SearchWarning[];
}

export function buildExaRequest(request: SearchRequest, product: ExaProduct = "lite"): ExaRequestPlan {
	const normalized = validateSearchRequest(request);
	if (normalized.social !== undefined) {
		throw createProviderError({ provider: "exa", kind: "unsupported", message: "Exa search does not provide a dedicated social/X constraint contract", retryable: false });
	}
	const warnings: SearchWarning[] = [];
	const appliedOptions: SearchOption[] = ["maxResults"];
	if (normalized.mode === "auto") appliedOptions.push("mode");
	else warnings.push({ code: "unsupported-option", option: "mode", message: `Exa ${product} does not apply a separate ${normalized.mode} ranking hint` });
	if (normalized.domains?.include !== undefined || normalized.domains?.exclude !== undefined) appliedOptions.push("domains");
	if (normalized.dateRange !== undefined) appliedOptions.push("dateRange");
	return {
		body: {
			query: normalized.query,
			type: product,
			numResults: normalized.maxResults,
			contents: { highlights: true },
			...(normalized.dateRange?.from === undefined ? {} : { startPublishedDate: exaDate(normalized.dateRange.from, false) }),
			...(normalized.dateRange?.to === undefined ? {} : { endPublishedDate: exaDate(normalized.dateRange.to, true) }),
			...domainQuery(normalized),
		},
		appliedOptions,
		warnings,
	};
}

function malformed(message: string): never {
	throw createProviderError({ provider: "exa", kind: "malformed", message: `Exa returned a malformed response (${message})`, retryable: false });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function excerptFromRecord(record: Record<string, unknown>): SearchExcerpt {
	if (Array.isArray(record.highlights)) {
		const highlights = record.highlights
			.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			.slice(0, 3);
		// Provider highlights are search evidence, not locally verified page quotes.
		if (highlights.length > 0) return { excerpt: highlights.join("\n").slice(0, 4_000), excerptKind: "provider-excerpt" };
	}
	const text = optionalString(record.text, 4_000);
	if (text !== undefined) return { excerpt: text, excerptKind: "provider-excerpt" };
	const summary = optionalString(record.summary, 4_000);
	return summary === undefined ? {} : { excerpt: summary, excerptKind: "provider-summary" };
}

function costFromResponse(value: unknown): number | undefined {
	if (!isRecord(value)) return undefined;
	const total = value.total;
	return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
}

function normalizeExaResponse(payload: unknown, request: SearchRequest, metadata: { readonly requestId?: string; readonly rateLimits?: ProviderRateLimitInfo }): SearchResponse {
	const normalized = validateSearchRequest(request);
	const root = objectValue(payload, "response", "exa");
	if (!Array.isArray(root.results)) return malformed("results is not an array");
	const results: SearchResult[] = [];
	let discarded = 0;
	for (const value of root.results) {
		// A single malformed result should not hide otherwise usable evidence.
		if (!isRecord(value)) {
			discarded += 1;
			continue;
		}
		const parsed = httpSource(value.url, "exa");
		if (parsed === undefined) {
			discarded += 1;
			continue;
		}
		const score = typeof value.score === "number" && Number.isFinite(value.score) ? Math.max(0, Math.min(1, value.score)) : undefined;
		results.push({
			url: parsed.url,
			title: optionalString(value.title, 500),
			domain: parsed.domain,
			publishedAt: optionalTimestamp(value.publishedDate),
			...excerptFromRecord(value),
			provider: "exa",
			searchQuery: normalized.query,
			sourceId: optionalString(value.id, 500),
			score,
		});
	}
	if (discarded > 0 && results.length === 0) return malformed("results contained no parseable HTTP URLs");
	// Billing metadata is useful but non-essential. Ignore an invalid optional
	// cost object rather than turning a successful search into a hard failure.
	const costUsd = costFromResponse(root.costDollars);
	const bodyRequestId = optionalString(root.requestId, 500);
	const usage = costUsd === undefined && metadata.rateLimits === undefined
		? undefined
		: { ...(costUsd === undefined ? {} : { costUsd }), ...(metadata.rateLimits === undefined ? {} : { rateLimits: metadata.rateLimits }) };
	return {
		query: normalized.query,
		results: results.slice(0, normalized.maxResults ?? 10),
		provider: "exa",
		appliedOptions: [],
		warnings: discarded > 0 ? [{ code: "partial-results", message: `Exa discarded ${discarded} malformed result entr${discarded === 1 ? "y" : "ies"}` }] : [],
		...(metadata.requestId === undefined && bodyRequestId === undefined ? {} : { requestId: metadata.requestId ?? bodyRequestId }),
		...(usage === undefined ? {} : { usage }),
	};
}

export class ExaProvider implements Provider {
	readonly id = "exa" as const;
	readonly capabilities = capabilities;
	readonly profile: ProviderProfile;
	readonly validateRequest: (request: SearchRequest) => ExaRequestPlan;
	private readonly apiKey?: string;
	private readonly endpoint: string;
	private readonly fetchImpl: SearchHttpFetch;
	private readonly maxResponseBytes: number;

	constructor(options: ExaAdapterOptions) {
		const { product } = options;
		this.validateRequest = request => buildExaRequest(request, product);
		this.profile = { auth: "direct", costModel: "usage-based", estimatedCostUsd: product === "auto" ? 0.007 : EXA_ESTIMATED_SEARCH_COST_USD };
		this.apiKey = options.apiKey;
		this.endpoint = options.endpoint ?? EXA_SEARCH_ENDPOINT;
		this.fetchImpl = options.fetchImpl ?? (fetch as SearchHttpFetch);
		this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_EXA_RESPONSE_BYTES;
	}

	async search(request: SearchRequest, signal: AbortSignal, _context: ProviderContext): Promise<SearchResponse> {
		const normalized = validateSearchRequest(request);
		const plan = this.validateRequest(normalized);
		const result = await postJson({
			provider: this.id,
			url: this.endpoint,
			headers: { "x-api-key": requireApiKey(this.id, this.apiKey) },
			body: plan.body,
			signal,
			fetchImpl: this.fetchImpl,
			maxResponseBytes: this.maxResponseBytes,
		}).catch(error => {
			if (!isProviderError(error) || error.provider !== "exa" || error.status !== 402 || error.usage !== undefined) throw error;
			throw createProviderError({
				provider: "exa", kind: "rateLimit", message: "Exa search requires additional credits (HTTP 402)",
				status: 402, retryable: false, fallbackSafe: true,
				requestId: error.requestId, rateLimits: error.rateLimits, retryAfterMs: error.retryAfterMs,
			});
		});
		const response = normalizeExaResponse(result.payload, normalized, result);
		return { ...response, appliedOptions: plan.appliedOptions, warnings: [...plan.warnings, ...response.warnings] };
	}
}

export function createExaProvider(options: ExaAdapterOptions): ExaProvider {
	return new ExaProvider(options);
}
