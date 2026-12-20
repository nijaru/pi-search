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
} from "./contracts";
import { createProviderError } from "./errors";
import { postJson, requireApiKey, httpSource, objectValue, optionalString, optionalTimestamp, type SearchHttpFetch } from "./provider-http";
import { searchObjective, validateSearchRequest } from "./search";

export const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
export const DEFAULT_EXA_RESPONSE_BYTES = 4 * 1024 * 1024;
export type ExaProduct = "lite" | "auto";

export interface ExaAdapterOptions {
	readonly product?: ExaProduct;
	readonly apiKey?: string;
	readonly endpoint?: string;
	readonly fetchImpl?: SearchHttpFetch;
	readonly maxResponseBytes?: number;
}

const capabilities: ProviderCapabilities = {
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
	readonly body: Record<string, unknown> & { type: ExaProduct };
	readonly appliedOptions: readonly SearchOption[];
}

export function buildExaRequest(request: SearchRequest, product: ExaProduct = "lite"): ExaRequestPlan {
	const normalized = validateSearchRequest(request);
	if (normalized.social !== undefined) {
		throw createProviderError({ provider: "exa", kind: "unsupported", message: "Exa search does not provide a dedicated social/X constraint contract", retryable: false });
	}
	const appliedOptions: SearchOption[] = ["maxResults", "mode"];
	if (normalized.objective) appliedOptions.push("objective");
	if (normalized.domains?.include !== undefined || normalized.domains?.exclude !== undefined) appliedOptions.push("domains");
	if (normalized.dateRange !== undefined) appliedOptions.push("dateRange");
	return {
		body: {
			...searchObjective(normalized),
			query: normalized.query,
			type: product,
			numResults: normalized.maxResults,
			contents: { highlights: true },
			...(normalized.dateRange?.from === undefined ? {} : { startPublishedDate: exaDate(normalized.dateRange.from, false) }),
			...(normalized.dateRange?.to === undefined ? {} : { endPublishedDate: exaDate(normalized.dateRange.to, true) }),
			...domainQuery(normalized),
		},
		appliedOptions,
	};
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

function exaUsage(payload: unknown, rateLimits?: ProviderRateLimitInfo) {
	const total = isRecord(payload) && isRecord(payload.costDollars) ? payload.costDollars.total : undefined;
	const costUsd = typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
	if (costUsd === undefined && rateLimits === undefined) return undefined;
	return { ...(costUsd === undefined ? {} : { costUsd }), ...(rateLimits === undefined ? {} : { rateLimits }) };
}

function normalizeExaResponse(payload: unknown, request: SearchRequest, metadata: { readonly requestId?: string; readonly rateLimits?: ProviderRateLimitInfo }): SearchResponse {
	const normalized = validateSearchRequest(request);
	const root = objectValue(payload, "response", "exa");
	const usage = exaUsage(root, metadata.rateLimits);
	const requestId = metadata.requestId ?? optionalString(root.requestId, 500);
	function malformed(message: string): never {
		throw createProviderError({ provider: "exa", kind: "malformed", message: `Exa returned a malformed response (${message})`, retryable: false, usage, requestId });
	}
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
	return {
		query: normalized.query,
		results,
		provider: "exa",
		appliedOptions: [],
		warnings: discarded > 0 ? [{ code: "partial-results", message: `Exa discarded ${discarded} malformed result entr${discarded === 1 ? "y" : "ies"}` }] : [],
		...(requestId === undefined ? {} : { requestId }),
		...(usage === undefined ? {} : { usage }),
	};
}

export class ExaProvider implements Provider {
	readonly id = "exa" as const;
	readonly capabilities = capabilities;
	readonly profile: ProviderProfile = { auth: "direct", costModel: "usage-based" };
	readonly validateRequest: (request: SearchRequest) => ExaRequestPlan;
	private readonly apiKey?: string;
	private readonly endpoint: string;
	private readonly fetchImpl: SearchHttpFetch;
	private readonly maxResponseBytes: number;

	constructor(options: ExaAdapterOptions) {
		const { product } = options;
		this.validateRequest = request => buildExaRequest(request, product);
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
			rejectionUsage: exaUsage,
		});
		const response = normalizeExaResponse(result.payload, normalized, result);
		return { ...response, product: plan.body.type, appliedOptions: plan.appliedOptions };
	}
}

export function createExaProvider(options: ExaAdapterOptions): ExaProvider {
	return new ExaProvider(options);
}
