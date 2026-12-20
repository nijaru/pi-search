import type { Provider, ProviderContext, ProviderId, SearchPlan, SearchRequest, SearchResponse } from "./contracts";
import { createProviderError, SearchToolError, toSearchToolError } from "./errors";
import { cleanupSearchResponse, MAX_SEARCH_DOMAIN_LENGTH } from "./search-cleanup";

export const DEFAULT_MAX_RESULTS = 10;
export const MAX_RESULTS = 20;
export const MAX_QUERY_LENGTH = 2_000;
export const MAX_SEARCH_QUERIES = 3;

export const MAX_SEARCH_DOMAIN_COUNT = 20;
export const MAX_SEARCH_DOMAIN_BYTES = 4_096;
export const MAX_EXECUTION_MODEL_LENGTH = 500;
export const MAX_SEARCH_HANDLE_COUNT = 20;
export const MAX_SEARCH_HANDLE_LENGTH = 15;
export const MAX_SEARCH_DATE_LENGTH = 64;
export const MAX_SEARCH_LOCATION_FIELD_LENGTH = 100;
export const MAX_SEARCH_CONTENT_TYPES = 2;
/** Native model-mediated search can spend tens of seconds grounding a query. */
export const DEFAULT_SEARCH_TIMEOUT_MS = 60_000;

function invalidRequest(message: string): SearchToolError {
	return new SearchToolError("WEB_SEARCH_INVALID_REQUEST", message);
}

/** One result set and one text label; never flatten a batch for dispatch. */
export function searchTerms(value: string | readonly string[]): Pick<SearchRequest, "query" | "batch"> {
	if (typeof value === "string") return { query: value };
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SEARCH_QUERIES) {
		throw invalidRequest(`Search query must be a string or 1–${MAX_SEARCH_QUERIES} related queries`);
	}
	const terms = Array.from(value, term => {
		if (typeof term !== "string" || !term.trim()) throw invalidRequest("Every search query must be a nonempty string");
		return term.trim();
	});
	if (new Set(terms).size !== terms.length) throw invalidRequest("Search queries must be distinct");
	return terms.length === 1 ? { query: terms[0]! } : { query: terms.join(" | "), batch: terms };
}

export function normalizeSearchDomain(value: string, field = "domain"): string {
	const domain = value.trim().toLowerCase();
	if (
		domain.length === 0 ||
		domain.length > MAX_SEARCH_DOMAIN_LENGTH ||
		!domain.includes(".") ||
		domain.includes("..") ||
		!domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
	) {
		throw invalidRequest(`Search ${field} must be a hostname without a scheme, path, port, or operators`);
	}
	return domain;
}

function normalizeDomainList(value: readonly string[] | undefined, field: string): string[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value)) {
		throw invalidRequest(`Search ${field} must be an array of domain strings`);
	}
	if (value.length > MAX_SEARCH_DOMAIN_COUNT) {
		throw invalidRequest(`Search ${field} must contain at most ${MAX_SEARCH_DOMAIN_COUNT} domains`);
	}
	let totalBytes = 0;
	const domains = value.map((domain, index) => {
		if (typeof domain !== "string" || domain.trim().length === 0) {
			throw invalidRequest(`Search ${field}[${index}] must be a non-empty string`);
		}
		const normalized = normalizeSearchDomain(domain, `${field}[${index}]`);
		totalBytes += new TextEncoder().encode(normalized).byteLength;
		if (totalBytes > MAX_SEARCH_DOMAIN_BYTES) {
			throw invalidRequest(`Search ${field} exceeds the ${MAX_SEARCH_DOMAIN_BYTES}-byte aggregate limit`);
		}
		return normalized;
	});
	return [...new Set(domains)];
}

function normalizeDate(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) throw invalidRequest(`Search ${field} must be an ISO-8601 date or date-time`);
	const normalized = value.trim();
	const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2}))?$/.exec(normalized);
	if (normalized.length > MAX_SEARCH_DATE_LENGTH || match === null) throw invalidRequest(`Search ${field} must be an ISO-8601 date or date-time`);
	const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetText] = match;
	const year = Number(yearText);
	const month = Number(monthText);
	const day = Number(dayText);
	const hour = hourText === undefined ? 0 : Number(hourText);
	const minute = minuteText === undefined ? 0 : Number(minuteText);
	const second = secondText === undefined ? 0 : Number(secondText);
	const offset = offsetText === undefined || offsetText === "Z" ? undefined : offsetText.replace(":", "");
	const offsetHour = offset === undefined ? 0 : Number(offset.slice(1, 3));
	const offsetMinute = offset === undefined ? 0 : Number(offset.slice(3, 5));
	const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
	if (
		month < 1 || month > 12 || day < 1 || day > daysInMonth ||
		hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59 ||
		offsetHour > 23 || offsetMinute > 59 || !Number.isFinite(Date.parse(normalized))
	) {
		throw invalidRequest(`Search ${field} must be an ISO-8601 date or date-time`);
	}
	return normalized;
}

function normalizeDateRange(value: SearchRequest["dateRange"]): SearchRequest["dateRange"] | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidRequest("Search dateRange must be an object");
	const from = normalizeDate(value.from, "dateRange.from");
	const to = normalizeDate(value.to, "dateRange.to");
	if (from !== undefined && to !== undefined) {
		const start = Date.parse(from);
		const end = Date.parse(to);
		// A date-only upper bound includes the whole UTC day, not just midnight.
		if (to.includes("T") ? start > end : start >= end + 86_400_000) {
			throw invalidRequest("Search dateRange.from must not be later than dateRange.to");
		}
	}
	if (from === undefined && to === undefined) return undefined;
	return { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
}

function normalizeHandles(value: readonly string[] | undefined, field: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw invalidRequest(`Search ${field} must be an array of X handles`);
	if (value.length > MAX_SEARCH_HANDLE_COUNT) throw invalidRequest(`Search ${field} must contain at most ${MAX_SEARCH_HANDLE_COUNT} handles`);
	const handles = value.map((handle, index) => {
		if (typeof handle !== "string") throw invalidRequest(`Search ${field}[${index}] must be a string`);
		const normalized = handle.trim().replace(/^@/, "").toLowerCase();
		if (normalized.length === 0 || normalized.length > MAX_SEARCH_HANDLE_LENGTH || !/^[A-Za-z0-9_]+$/.test(normalized)) {
			throw invalidRequest(`Search ${field}[${index}] must be an X handle without spaces or punctuation`);
		}
		return normalized;
	});
	return [...new Set(handles)];
}

function normalizeLocation(value: SearchRequest["userLocation"]): SearchRequest["userLocation"] | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidRequest("Search userLocation must be an object");
	if (value.type !== "approximate") throw invalidRequest("Search userLocation.type must be approximate");
	const field = (candidate: unknown, name: string): string | undefined => {
		if (candidate === undefined) return undefined;
		if (typeof candidate !== "string" || candidate.trim().length === 0 || candidate.length > MAX_SEARCH_LOCATION_FIELD_LENGTH) {
			throw invalidRequest(`Search userLocation.${name} must be a non-empty string of at most ${MAX_SEARCH_LOCATION_FIELD_LENGTH} characters`);
		}
		return candidate.trim();
	};
	const country = field(value.country, "country");
	if (country !== undefined && !/^[A-Za-z]{2}$/.test(country)) throw invalidRequest("Search userLocation.country must be a two-letter ISO country code");
	const region = field(value.region, "region");
	const city = field(value.city, "city");
	const timezone = field(value.timezone, "timezone");
	if (country === undefined && region === undefined && city === undefined && timezone === undefined) throw invalidRequest("Search userLocation must include a location field");
	return {
		type: "approximate",
		...(country === undefined ? {} : { country: country.toUpperCase() }),
		...(region === undefined ? {} : { region }),
		...(city === undefined ? {} : { city }),
		...(timezone === undefined ? {} : { timezone }),
	};
}

function normalizeContentTypes(value: SearchRequest["searchContentTypes"]): SearchRequest["searchContentTypes"] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SEARCH_CONTENT_TYPES) throw invalidRequest(`Search searchContentTypes must contain 1-${MAX_SEARCH_CONTENT_TYPES} items`);
	const types = value.map((item, index) => {
		if (item !== "text" && item !== "image") throw invalidRequest(`Search searchContentTypes[${index}] must be text or image`);
		return item;
	});
	return [...new Set(types)];
}

function normalizeImageSettings(value: SearchRequest["imageSettings"]): SearchRequest["imageSettings"] | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidRequest("Search imageSettings must be an object");
	const maxResults = value.maxResults;
	if (maxResults !== undefined && (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS)) throw invalidRequest(`Search imageSettings.maxResults must be an integer between 1 and ${MAX_RESULTS}`);
	if (value.caption !== undefined && typeof value.caption !== "boolean") throw invalidRequest("Search imageSettings.caption must be a boolean");
	if (maxResults === undefined && value.caption === undefined) return undefined;
	return {
		...(maxResults === undefined ? {} : { maxResults }),
		...(value.caption === undefined ? {} : { caption: value.caption }),
	};
}

function normalizeSocial(value: SearchRequest["social"]): SearchRequest["social"] | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidRequest("Search social must be an object");
	if (value.understandImages !== undefined && typeof value.understandImages !== "boolean") throw invalidRequest("Search social.understandImages must be a boolean");
	if (value.understandVideos !== undefined && typeof value.understandVideos !== "boolean") throw invalidRequest("Search social.understandVideos must be a boolean");
	const includeList = normalizeHandles(value.includeHandles, "social.includeHandles");
	const excludeList = normalizeHandles(value.excludeHandles, "social.excludeHandles");
	const includeHandles = includeList !== undefined && includeList.length > 0 ? includeList : undefined;
	const excludeHandles = excludeList !== undefined && excludeList.length > 0 ? excludeList : undefined;
	if (includeHandles !== undefined && excludeHandles !== undefined) {
		const excluded = new Set(excludeHandles);
		const overlap = includeHandles.find((handle) => excluded.has(handle));
		if (overlap !== undefined) throw invalidRequest(`Search social handle cannot be both included and excluded: ${overlap}`);
	}
	const understandImages = value.understandImages === true ? true : undefined;
	const understandVideos = value.understandVideos === true ? true : undefined;
	if (includeHandles === undefined && excludeHandles === undefined && understandImages === undefined && understandVideos === undefined) return undefined;
	return {
		...(includeHandles === undefined ? {} : { includeHandles }),
		...(excludeHandles === undefined ? {} : { excludeHandles }),
		...(understandImages === undefined ? {} : { understandImages }),
		...(understandVideos === undefined ? {} : { understandVideos }),
	};
}

/** Hard constraints shared by the search and research request boundaries. */
export interface NormalizedSearchFilters {
	readonly domains?: SearchRequest["domains"];
	readonly dateRange?: SearchRequest["dateRange"];
}

/** Validate and normalize domain and date constraints before routing or dispatch. */
export function normalizeSearchFilters(domains: SearchRequest["domains"], dateRange: SearchRequest["dateRange"]): NormalizedSearchFilters {
	if (
		domains !== undefined &&
		(typeof domains !== "object" || domains === null || Array.isArray(domains))
	) {
		throw invalidRequest("Search domains must be an object");
	}
	const includeList = normalizeDomainList(domains?.include, "domains.include");
	const excludeList = normalizeDomainList(domains?.exclude, "domains.exclude");
	// An empty list is the same request as an omitted list. Collapsing it keeps
	// router capability checks and provider payload builders from treating an
	// empty filter object as a hard constraint.
	const include = includeList !== undefined && includeList.length > 0 ? includeList : undefined;
	const exclude = excludeList !== undefined && excludeList.length > 0 ? excludeList : undefined;
	if (include !== undefined && exclude !== undefined) {
		const excluded = new Set(exclude);
		const overlap = include.find((domain) => excluded.has(domain));
		if (overlap !== undefined) {
			throw invalidRequest(`Search domain cannot be both included and excluded: ${overlap}`);
		}
	}
	return {
		domains: include === undefined && exclude === undefined
			? undefined
			: { ...(include === undefined ? {} : { include }), ...(exclude === undefined ? {} : { exclude }) },
		dateRange: normalizeDateRange(dateRange),
	};
}

/** Parallel and Exa accept a ranking goal separately from query terms. */
export function searchObjective(request: SearchRequest): { objective?: string } {
	const hint = request.mode === "fresh" ? "Prefer the most recent relevant publications and updates."
		: request.mode === "keyword" ? "Prefer sources matching the exact query terms." : undefined;
	const objective = [request.objective, hint].filter(Boolean).join("\n");
	return objective ? { objective } : {};
}

/** Validate and normalize the public search request before any provider call. */
export function validateSearchRequest(request: SearchRequest): SearchRequest {
	if (request === null || typeof request !== "object") {
		throw invalidRequest("Search request must be an object");
	}
	if (typeof request.query !== "string") {
		throw invalidRequest("Search query must be a string");
	}
	const { query, batch } = searchTerms(request.batch ?? request.query.trim());
	if (query.length === 0) {
		throw invalidRequest("Search query must not be empty");
	}
	if (query.length > MAX_QUERY_LENGTH) {
		throw invalidRequest(`Search query must be at most ${MAX_QUERY_LENGTH} characters`);
	}

	if (request.objective !== undefined && (typeof request.objective !== "string" ||
		!request.objective.trim() || request.objective.length > MAX_QUERY_LENGTH)) {
		throw invalidRequest(`Search objective must be nonempty and at most ${MAX_QUERY_LENGTH} characters`);
	}
	const objective = request.objective?.trim();
	const maxResults = request.maxResults ?? DEFAULT_MAX_RESULTS;
	if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS) {
		throw invalidRequest(`Search maxResults must be an integer between 1 and ${MAX_RESULTS}`);
	}
	if (request.executionModel !== undefined && typeof request.executionModel !== "string") throw invalidRequest("Search executionModel must be a string");
	const executionModel = request.executionModel === undefined ? undefined : request.executionModel.trim();
	if (executionModel !== undefined && (executionModel.length === 0 || executionModel.length > MAX_EXECUTION_MODEL_LENGTH)) {
		throw invalidRequest(`Search executionModel must be between 1 and ${MAX_EXECUTION_MODEL_LENGTH} characters`);
	}
	const mode = request.mode ?? "auto";
	if (mode !== "auto" && mode !== "keyword" && mode !== "fresh") {
		throw invalidRequest("Search mode must be auto, keyword, or fresh");
	}
	const filters = normalizeSearchFilters(request.domains, request.dateRange);
	if (request.scope !== undefined && request.scope !== "x") throw invalidRequest("Search scope must be x when supplied");
	const social = normalizeSocial(request.social) ?? (request.scope === "x" ? {} : undefined);
	const userLocation = normalizeLocation(request.userLocation);
	const searchContentTypes = normalizeContentTypes(request.searchContentTypes);
	const imageSettings = normalizeImageSettings(request.imageSettings);
	if (imageSettings !== undefined && !searchContentTypes?.includes("image")) throw invalidRequest("Search imageSettings requires searchContentTypes to include image");
	const searchContextSize = request.searchContextSize ?? undefined;
	if (searchContextSize !== undefined && !["low", "medium", "high"].includes(searchContextSize)) throw invalidRequest("Search searchContextSize must be low, medium, or high");
	const returnTokenBudget = request.returnTokenBudget ?? undefined;
	if (returnTokenBudget !== undefined && returnTokenBudget !== "default" && returnTokenBudget !== "unlimited") throw invalidRequest("Search returnTokenBudget must be default or unlimited");
	const externalWebAccess = request.externalWebAccess ?? undefined;
	if (externalWebAccess !== undefined && typeof externalWebAccess !== "boolean") throw invalidRequest("Search externalWebAccess must be a boolean");
	const answerMode = request.answerMode ?? "auto";
	if (answerMode !== "auto" && answerMode !== "evidence") {
		throw invalidRequest("Search answerMode must be auto or evidence");
	}

	return {
		...request,
		query,
		batch,
		objective: objective && (objective === query || batch?.includes(objective)) ? undefined : objective,
		mode,
		maxResults,
		executionModel,
		// Overwrite the raw fields even when normalization removes an empty
		// constraint; otherwise routing still sees the original object.
		dateRange: filters.dateRange,
		social,
		userLocation,
		searchContentTypes,
		imageSettings,
		searchContextSize,
		returnTokenBudget,
		externalWebAccess,
		answerMode,
		domains: filters.domains,
	};
}

export interface ExecuteSearchOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	/** Absolute epoch deadline shared by every automatic attempt and fallback. */
	readonly deadline?: number;
	readonly context?: ProviderContext;
}

function searchTimeoutMs(provider: ProviderId, options: ExecuteSearchOptions): number {
	if (options.signal?.aborted) {
		const timedOut = options.signal.reason instanceof DOMException && options.signal.reason.name === "TimeoutError";
		throw toSearchToolError(
			createProviderError({
				provider,
				kind: timedOut ? "timeout" : "canceled",
				message: timedOut ? "Search deadline exceeded" : "Search canceled",
				retryable: timedOut,
			}),
			provider,
		);
	}

	const remainingMs = options.deadline === undefined ? undefined : options.deadline - Date.now();
	if (remainingMs !== undefined && remainingMs <= 0) {
		throw toSearchToolError(
			createProviderError({
				provider,
				kind: "timeout",
				message: "Search deadline exceeded",
				retryable: true,
			}),
			provider,
		);
	}
	const timeoutMs = options.timeoutMs === undefined
		? remainingMs ?? DEFAULT_SEARCH_TIMEOUT_MS
		: remainingMs === undefined ? options.timeoutMs : Math.min(options.timeoutMs, remainingMs);
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw invalidRequest("Search timeoutMs must be positive");
	}
	return timeoutMs;
}

/** Execute one provider call with caller cancellation and a hard deadline. */
export async function executeSearch(
	provider: Provider,
	request: SearchRequest,
	options: ExecuteSearchOptions = {},
): Promise<SearchResponse> {
	const normalized = validateSearchRequest(request);
	if (normalized.batch && !provider.capabilities.batch) {
		throw toSearchToolError(createProviderError({ provider: provider.id, kind: "unsupported", retryable: false,
			fallbackSafe: true, message: "This provider requires a single query" }), provider.id);
	}
	const timeoutMs = searchTimeoutMs(provider.id, options);
	const deadline = Date.now() + timeoutMs;

	const controller = new AbortController();
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	let rejectCanceled: ((error: SearchToolError) => void) | undefined;
	const canceled = new Promise<never>((_, reject) => {
		rejectCanceled = reject;
	});
	const onAbort = () => {
		const deadlineAbort = options.signal?.reason instanceof DOMException && options.signal.reason.name === "TimeoutError";
		controller.abort(options.signal?.reason);
		rejectCanceled?.(
			toSearchToolError(
				createProviderError({
					provider: provider.id,
					kind: deadlineAbort ? "timeout" : "canceled",
					message: deadlineAbort ? "Search deadline exceeded" : "Search canceled",
					retryable: deadlineAbort,
				}),
				provider.id,
			),
		);
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	let rejectTimedOut: ((error: SearchToolError) => void) | undefined;
	const timedOut = new Promise<never>((_, reject) => {
		rejectTimedOut = reject;
		timeoutId = setTimeout(() => {
			controller.abort(new DOMException("Search deadline exceeded", "TimeoutError"));
			rejectTimedOut?.(
				toSearchToolError(
					createProviderError({
						provider: provider.id,
						kind: "timeout",
						message: `Search timed out after ${timeoutMs}ms`,
						retryable: true,
					}),
					provider.id,
				),
			);
		}, timeoutMs);
	});

	const providerCall = Promise.resolve().then(() => {
		searchTimeoutMs(provider.id, { ...options, deadline, signal: controller.signal });
		return provider.search(normalized, controller.signal, { ...options.context, deadline });
	});
	let usage: SearchResponse["usage"];
	try {
		const response = await Promise.race([providerCall, timedOut, canceled]);
		usage = response.usage;
		// Synchronous work can overrun the deadline before the timer runs.
		searchTimeoutMs(provider.id, { ...options, deadline });
		const cleaned = cleanupSearchResponse(response, normalized, provider.id);
		searchTimeoutMs(provider.id, { ...options, deadline });
		return cleaned;
	} catch (error) {
		const failure = toSearchToolError(error, provider.id);
		if (usage === undefined || failure.usage !== undefined) throw failure;
		throw new SearchToolError(failure.code, failure.message.slice(failure.code.length + 2), { ...failure, usage });
	} finally {
		if (timeoutId !== undefined) {
			clearTimeout(timeoutId);
		}
		options.signal?.removeEventListener("abort", onAbort);
	}
}

export function canUseSearchFallback(error: unknown): boolean {
	if (!(error instanceof SearchToolError) || error.usage !== undefined) return false;
	if (error.kind !== undefined && ["network", "timeout", "canceled", "malformed", "http", "unknown"].includes(error.kind)) return false;
	return error.fallbackSafe || ((error.kind === "auth" || error.kind === "rateLimit") && (error.status === 401 || error.status === 403 || error.status === 429));
}

/** Single-provider adapters and router plans share the same execution boundary. */
export function searchPlan(source: Provider | SearchPlan): SearchPlan {
	return "providers" in source ? source : { providers: [source] };
}

export type SearchAttempt = typeof executeSearch;

/** Sequential safe fallback, with one deadline and no configured route attempted twice. */
export async function executeSearchPlan(
	plan: SearchPlan,
	request: SearchRequest,
	options: ExecuteSearchOptions = {},
	attempt: SearchAttempt = executeSearch,
): Promise<SearchResponse & { readonly attemptedProviders: readonly ProviderId[] }> {
	const normalized = validateSearchRequest(request);
	const deadline = options.deadline ?? Date.now() + (options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS);
	const started = performance.now();
	const attemptedProviders: ProviderId[] = [];
	const failures: string[] = [];
	for (const candidate of plan.providers) {
		try {
			searchTimeoutMs(candidate.id, { ...options, deadline });
			attemptedProviders.push(candidate.id);
			const response = await attempt(candidate, normalized, { ...options, deadline });
			return {
				...response, attemptedProviders,
				latencyMs: response.latencyMs ?? Math.round(performance.now() - started),
				...(normalized.batch ? { batchSize: normalized.batch.length } : {}),
				warnings: failures.length === 0 ? response.warnings : [
					...response.warnings,
					{ code: "provider-fallback", message: `Used ${candidate.id} after safe failures: ${failures.join("; ")}` },
				],
			};
		} catch (error) {
			const failure = toSearchToolError(error, candidate.id);
			const detail = failure.message.slice(failure.code.length + 2);
			// Keyless Firecrawl cannot charge an account. A transient service/network
			// failure may advance to an already-admitted alternative, while retaining
			// the same total deadline. Do not relax ambiguous metered failure handling.
			const keylessOutage = candidate.id === "firecrawl" && candidate.profile.auth === "none" && candidate.profile.costModel === "free" &&
				failure.usage === undefined && failure.retryable === true &&
				(failure.kind === "network" || (failure.kind === "http" && (failure.status ?? 0) >= 500));
			if ((!canUseSearchFallback(failure) && !keylessOutage) || candidate === plan.providers.at(-1)) {
				throw failures.length === 0 ? failure : new SearchToolError(failure.code, `${detail}; earlier attempts: ${failures.join("; ")}`, failure);
			}
			failures.push(`${candidate.id}: ${detail}`);
		}
	}
	throw new Error("Search plan must contain a provider");
}
