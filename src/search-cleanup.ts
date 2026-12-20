import type { ProviderId, SearchAnswer, SearchCitation, SearchExcerpt, SearchRequest, SearchResponse, SearchResult, SearchWarning } from "./contracts";
import { copySearchExcerpt } from "./search-excerpt";

export const MAX_SEARCH_URL_LENGTH = 8_192;
export const MAX_SEARCH_TITLE_LENGTH = 500;
export const MAX_SEARCH_EXCERPT_LENGTH = 4_000;
export const MAX_SEARCH_DOMAIN_LENGTH = 253;
export const MAX_SEARCH_SOURCE_ID_LENGTH = 500;
export const MAX_SEARCH_QUERY_LENGTH = 2_000;
export const MAX_SEARCH_ANSWER_LENGTH = 8_000;
const MAX_SEARCH_CITATIONS = 20;

export interface CanonicalSearchUrl {
	readonly url: string;
	readonly domain: string;
	readonly sourceUrl?: string;
}

function boundedString(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	return trimmed.slice(0, maxLength);
}

/** Normalize URL identity without guessing repairs to opaque paths or queries. */
export function normalizeSearchUrl(value: unknown): CanonicalSearchUrl | undefined {
	if (typeof value !== "string") return undefined;
	const raw = value.trim();
	if (raw.length === 0 || raw.length > MAX_SEARCH_URL_LENGTH) return undefined;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (parsed.username || parsed.password) return undefined;
		parsed.hash = "";
		parsed.hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
		const url = parsed.href;
		if (url.length > MAX_SEARCH_URL_LENGTH) return undefined;
		const domain = parsed.hostname.toLowerCase().replace(/\.$/, "");
		if (domain.length === 0 || domain.length > MAX_SEARCH_DOMAIN_LENGTH) return undefined;
		return {
			url,
			domain,
			...(url === raw ? {} : { sourceUrl: raw }),
		};
	} catch {
		return undefined;
	}
}

/** Return the conservative identity used to deduplicate search and fetch URLs. */
export function searchUrlIdentity(value: unknown): string | undefined {
	return normalizeSearchUrl(value)?.url;
}

/** Match a canonical result hostname against an exact host or its subdomains. */
export function matchesSearchDomain(hostname: string, domain: string): boolean {
	const normalizedHostname = hostname.toLowerCase().replace(/\.$/, "");
	const normalizedDomain = domain.toLowerCase().replace(/\.$/, "");
	return normalizedHostname === normalizedDomain || normalizedHostname.endsWith(`.${normalizedDomain}`);
}

function resultMatchesDomainFilter(result: SearchResult, request: SearchRequest): boolean {
	const include = request.domains?.include;
	const exclude = request.domains?.exclude;
	if (include !== undefined && include.length > 0 && !include.some((domain) => matchesSearchDomain(result.domain ?? "", domain))) {
		return false;
	}
	return exclude === undefined || !exclude.some((domain) => matchesSearchDomain(result.domain ?? "", domain));
}

function optionalTimestamp(value: unknown): string | undefined {
	const candidate = boundedString(value, 100);
	return candidate !== undefined && Number.isFinite(Date.parse(candidate)) ? candidate : undefined;
}

/** Inclusive UTC day boundaries for date-only bounds; exact instants otherwise. */
function dateBoundaryMs(value: string | undefined, endOfDay: boolean): number | undefined {
	if (value === undefined) return undefined;
	const milliseconds = Date.parse(value);
	if (!Number.isFinite(milliseconds)) return undefined;
	return endOfDay && !value.includes("T") ? milliseconds + 86_400_000 - 1 : milliseconds;
}

/** Enforce inclusive date bounds without claiming undated evidence was verified. */
export function filterSearchResultsByDateRange(
	results: readonly SearchResult[],
	range: SearchRequest["dateRange"],
): { readonly results: readonly SearchResult[]; readonly removed: number; readonly unverified: number } {
	const fromMs = dateBoundaryMs(range?.from, false);
	const toMs = dateBoundaryMs(range?.to, true);
	if (fromMs === undefined && toMs === undefined) return { results, removed: 0, unverified: 0 };
	const kept: SearchResult[] = [];
	let removed = 0;
	let unverified = 0;
	for (const result of results) {
		const publishedMs = result.publishedAt === undefined ? Number.NaN : Date.parse(result.publishedAt);
		if (!Number.isFinite(publishedMs)) {
			unverified += 1;
			kept.push(result);
		} else if ((fromMs !== undefined && publishedMs < fromMs) || (toMs !== undefined && publishedMs > toMs)) {
			removed += 1;
		} else {
			kept.push(result);
		}
	}
	return { results: kept, removed, unverified };
}

function optionalScore(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.max(0, Math.min(1, value));
}

function normalizeResult(value: unknown, request: SearchRequest, provider: ProviderId, onInvalidExcerpt: () => void): SearchResult | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const result = value as Partial<SearchResult>;
	const parsed = normalizeSearchUrl(result.url);
	if (parsed === undefined) return undefined;
	const title = boundedString(result.title, MAX_SEARCH_TITLE_LENGTH);
	const publishedAt = optionalTimestamp(result.publishedAt);
	const excerpt = boundedString(result.excerpt, MAX_SEARCH_EXCERPT_LENGTH);
	const excerptKind = result.excerptKind;
	const validKind = excerptKind === "provider-excerpt" || excerptKind === "provider-summary" || excerptKind === "provider-text";
	// Unknown provenance cannot be repaired by guessing from the adapter id.
	const excerptFields: SearchExcerpt = excerpt !== undefined && validKind ? { excerpt, excerptKind } : {};
	if (excerpt !== undefined && !validKind) onInvalidExcerpt();
	const sourceId = boundedString(result.sourceId, MAX_SEARCH_SOURCE_ID_LENGTH);
	const score = optionalScore(result.score);
	const upstreamProvider = boundedString(result.upstreamProvider, 100);
	const suppliedSource = normalizeSearchUrl(result.sourceUrl);
	const sourcePage = normalizeSearchUrl(result.sourcePageUrl);
	const sourceUrl = suppliedSource === undefined || result.sourceUrl?.trim() === parsed.url
		? parsed.sourceUrl
		: boundedString(result.sourceUrl, MAX_SEARCH_URL_LENGTH);
	return {
		url: parsed.url,
		...(sourceUrl === undefined ? {} : { sourceUrl }),
		...(sourcePage === undefined || sourcePage.url === parsed.url ? {} : { sourcePageUrl: sourcePage.url }),
		...(title === undefined ? {} : { title }),
		domain: parsed.domain,
		...(publishedAt === undefined ? {} : { publishedAt }),
		...excerptFields,
		provider,
		...(upstreamProvider === undefined ? {} : { upstreamProvider }),
		searchQuery: request.query,
		...(sourceId === undefined ? {} : { sourceId }),
		...(score === undefined ? {} : { score }),
	};
}

function normalizeAnswer(answer: SearchAnswer | undefined, provider: ProviderId, results: readonly SearchResult[], request: SearchRequest, onTruncated?: () => void): SearchAnswer | undefined {
	if (answer === undefined || request.answerMode === "evidence") return undefined;
	// Citation offsets address the exact provider text, including whitespace.
	if (typeof answer.text !== "string" || answer.text.trim().length === 0) return undefined;
	const text = answer.text.slice(0, MAX_SEARCH_ANSWER_LENGTH);
	if (text.length < answer.text.length) onTruncated?.();
	const resultUrls = new Set(results.map((result) => result.url));
	const citations: SearchCitation[] = [];
	for (const citationValue of Array.isArray(answer.citations) ? answer.citations : []) {
		if (typeof citationValue !== "object" || citationValue === null || Array.isArray(citationValue)) continue;
		const citation = citationValue as Partial<SearchCitation>;
		const parsed = normalizeSearchUrl(citation.url);
		if (parsed === undefined || !resultUrls.has(parsed.url) || citations.some((item) => item.url === parsed.url)) continue;
		const title = boundedString(citation.title, MAX_SEARCH_TITLE_LENGTH);
		const sourceId = boundedString(citation.sourceId, MAX_SEARCH_SOURCE_ID_LENGTH);
		const startIndex = typeof citation.startIndex === "number" && Number.isInteger(citation.startIndex) && citation.startIndex >= 0 && citation.startIndex <= text.length ? citation.startIndex : undefined;
		const endIndex = typeof citation.endIndex === "number" && Number.isInteger(citation.endIndex) && citation.endIndex >= (startIndex ?? 0) && citation.endIndex <= text.length ? citation.endIndex : undefined;
		citations.push({
			url: parsed.url,
			...(title === undefined ? {} : { title }),
			...(sourceId === undefined ? {} : { sourceId }),
			...(startIndex === undefined ? {} : { startIndex }),
			...(endIndex === undefined ? {} : { endIndex }),
		});
		if (citations.length >= MAX_SEARCH_CITATIONS) break;
	}
	if (citations.length === 0) return undefined;
	return {
		text,
		contentTrust: "untrusted",
		provider,
		...(typeof answer.executionModel === "string" ? { executionModel: answer.executionModel.slice(0, 500) } : {}),
		citations,
	};
}

function mergeResult(current: SearchResult, candidate: SearchResult): SearchResult {
	return {
		...current,
		...(current.sourceUrl === undefined && candidate.sourceUrl !== undefined ? { sourceUrl: candidate.sourceUrl } : {}),
		...(current.sourcePageUrl === undefined && candidate.sourcePageUrl !== undefined ? { sourcePageUrl: candidate.sourcePageUrl } : {}),
		...(current.title === undefined && candidate.title !== undefined ? { title: candidate.title } : {}),
		...(current.publishedAt === undefined && candidate.publishedAt !== undefined ? { publishedAt: candidate.publishedAt } : {}),
		...copySearchExcerpt(current.excerpt === undefined ? candidate : current),
		...(current.sourceId === undefined && candidate.sourceId !== undefined ? { sourceId: candidate.sourceId } : {}),
		...(current.score === undefined && candidate.score !== undefined ? { score: candidate.score } : {}),
	};
}

/** Normalize provider output once at the shared search boundary. */
export function cleanupSearchResponse(response: SearchResponse, request: SearchRequest, provider: ProviderId): SearchResponse {
	const candidates = Array.isArray(response.results) ? response.results : [];
	const eligible: SearchResult[] = [];
	let discarded = Array.isArray(response.results) ? 0 : 1;
	let domainDiscarded = 0;
	let invalidExcerpts = 0;
	for (const value of candidates) {
		const normalized = normalizeResult(value, request, provider, () => { invalidExcerpts += 1; });
		if (normalized === undefined) {
			discarded += 1;
			continue;
		}
		if (!resultMatchesDomainFilter(normalized, request)) {
			domainDiscarded += 1;
			continue;
		}
		eligible.push(normalized);
	}
	const warnings: SearchWarning[] = Array.isArray(response.warnings) ? [...response.warnings] : [];
	if (discarded > 0) {
		warnings.push({
			code: "partial-results",
			message: `Search discarded ${discarded} malformed result entr${discarded === 1 ? "y" : "ies"}`,
		});
	}
	if (invalidExcerpts > 0) {
		warnings.push({
			code: "partial-results",
			message: `Search omitted ${invalidExcerpts} excerpt${invalidExcerpts === 1 ? "" : "s"} with missing or invalid provenance`,
		});
	}
	if (domainDiscarded > 0) {
		warnings.push({
			code: "partial-results",
			message: `Search removed ${domainDiscarded} result entr${domainDiscarded === 1 ? "y" : "ies"} outside the requested domain constraints`,
		});
	}
	// Shared with adapters whose date operators widen the provider's window.
	// Normalize citations only after filtering, so discarded evidence cannot
	// remain cited by a provider answer.
	const dated = filterSearchResultsByDateRange(eligible, request.dateRange);
	if (dated.removed > 0) {
		warnings.push({
			code: "partial-results",
			message: `Search removed ${dated.removed} result entr${dated.removed === 1 ? "y" : "ies"} outside the requested date range`,
		});
	}
	if (dated.unverified > 0 && !warnings.some((item) => item.code === "partial-results" && item.option === "dateRange")) {
		warnings.push({
			code: "partial-results", option: "dateRange",
			message: `Search could not verify the publication date of ${dated.unverified} result entr${dated.unverified === 1 ? "y" : "ies"} against the requested date range`,
		});
	}
	const results = new Map<string, SearchResult>();
	for (const result of dated.results) {
		const current = results.get(result.url);
		results.set(result.url, current === undefined ? result : mergeResult(current, result));
	}
	const normalizedResults = [...results.values()].slice(0, request.maxResults ?? 10);
	const appliedOptions = [...response.appliedOptions];
	if (request.objective && !appliedOptions.includes("objective")) {
		warnings.push({ code: "unsupported-option", option: "objective", message: "This provider used the query without the optional ranking objective" });
	}
	if ((request.domains?.include?.length ?? 0) > 0 || (request.domains?.exclude?.length ?? 0) > 0) {
		if (!appliedOptions.includes("domains")) appliedOptions.push("domains");
	}
	if (request.dateRange !== undefined && !appliedOptions.includes("dateRange")) {
		appliedOptions.push("dateRange");
	}
	const answer = normalizeAnswer(response.answer, provider, normalizedResults, request, () => {
		warnings.push({
			code: "partial-results",
			message: `Provider answer was truncated to ${MAX_SEARCH_ANSWER_LENGTH} characters`,
		});
	});
	const { answer: _ignoredAnswer, ...responseWithoutAnswer } = response;
	return {
		...responseWithoutAnswer,
		query: request.query,
		provider,
		results: normalizedResults,
		...(answer === undefined ? {} : { answer }),
		appliedOptions,
		warnings,
	};
}
