import type { Provider, ProviderCapabilities, ProviderProfile, SearchRequest, SearchResult, SearchWarning } from "./contracts";
import { createProviderError, isProviderError } from "./errors";
import { httpSource, objectValue, optionalString, postJson, type SearchHttpFetch } from "./provider-http";
import { validateSearchRequest } from "./search";

export const FIRECRAWL_SEARCH_ENDPOINT = "https://api.firecrawl.dev/v2/search";
const capabilities: ProviderCapabilities = { keyword: true, excerpts: true, domainFilter: true, combinedDomainFilters: false };
const profile: ProviderProfile = { auth: "none", costModel: "free", estimatedCostUsd: 0 };

function prepare(request: SearchRequest) {
	const normalized = validateSearchRequest(request);
	// Do not translate hard constraints into best-effort search operators.
	if ((normalized.domains?.include?.length && normalized.domains?.exclude?.length) || normalized.dateRange !== undefined || normalized.social !== undefined
		|| normalized.executionModel !== undefined || normalized.searchContextSize !== undefined
		|| normalized.returnTokenBudget !== undefined || normalized.externalWebAccess !== undefined
		|| normalized.userLocation !== undefined || normalized.searchContentTypes !== undefined || normalized.imageSettings !== undefined) {
		throw createProviderError({ provider: "firecrawl", kind: "unsupported", message: "Firecrawl supports web queries with either include or exclude domains, not both, and no other hard constraints", fallbackSafe: true, retryable: false });
	}
	return normalized;
}

/** Always keyless: never reads account credentials, even when installed alongside the CLI. */
export function createFirecrawlProvider(fetchImpl: SearchHttpFetch = fetch as SearchHttpFetch): Provider {
	// Instance-local backoff, not an inferred provider quota. No timers, retries or persistence.
	let blockedUntil = 0;
	function checkAvailability() {
		const retryAfterMs = blockedUntil - Date.now();
		if (retryAfterMs > 0) throw createProviderError({ provider: "firecrawl", kind: "rateLimit",
			message: "Firecrawl keyless search is in cooldown after a quota refusal", retryable: true, fallbackSafe: true, retryAfterMs });
	}
	return {
		id: "firecrawl", capabilities, profile, checkAvailability,
		validateRequest(request) { prepare(request); },
		async search(request, signal) {
			const normalized = prepare(request);
			if (signal.aborted) throw createProviderError({ provider: "firecrawl", kind: "canceled", message: "Search canceled", retryable: false });
			checkAvailability();
			const { payload, requestId, rateLimits } = await postJson({
				provider: "firecrawl", url: FIRECRAWL_SEARCH_ENDPOINT, headers: {},
				body: { query: normalized.query, limit: normalized.maxResults ?? 10, sources: [{ type: "web" }],
					...(normalized.domains?.include?.length ? { includeDomains: normalized.domains.include } : {}),
					...(normalized.domains?.exclude?.length ? { excludeDomains: normalized.domains.exclude } : {}) },
				signal, fetchImpl,
			}).catch(error => {
				// Firecrawl Local documents 402 alongside 401/403/429 for keyless refusal.
				// This adapter never authenticates or incurs account billing.
				if (!isProviderError(error) || error.usage !== undefined || ![401, 402, 403, 429].includes(error.status ?? 0)) throw error;
				const delay = Math.max(1_000, error.retryAfterMs ?? 60_000);
				blockedUntil = Math.max(blockedUntil, Date.now() + delay);
				throw createProviderError({ provider: "firecrawl", kind: "rateLimit", message: "Firecrawl keyless access refused (quota or sign-in required)", status: error.status,
					requestId: error.requestId, rateLimits: error.rateLimits, retryAfterMs: delay, retryable: true, fallbackSafe: true });
			});
			const root = objectValue(payload, "response", "firecrawl");
			const malformed = () => createProviderError({ provider: "firecrawl", kind: "malformed", message: "Firecrawl returned no valid web result envelope", retryable: false, requestId });
			if (root.success !== true) throw malformed();
			const data = objectValue(root.data, "data", "firecrawl");
			if (!Array.isArray(data.web)) throw malformed();
			const results: SearchResult[] = [];
			let discarded = 0;
			for (const hit of data.web) {
				if (typeof hit !== "object" || hit === null || Array.isArray(hit)) { discarded++; continue; }
				const item = hit as Record<string, unknown>;
				const source = httpSource(item.url, "firecrawl");
				if (!source) { discarded++; continue; }
				const excerpt = optionalString(item.description, 4000);
				const metadata = { ...source, title: optionalString(item.title, 500), provider: "firecrawl" as const, searchQuery: normalized.query };
				results.push(excerpt === undefined ? metadata : { ...metadata, excerpt, excerptKind: "provider-excerpt" });
			}
			if (discarded && !results.length) throw malformed();
			const warnings: SearchWarning[] = [];
			if (discarded) warnings.push({ code: "partial-results", message: `Firecrawl discarded ${discarded} malformed results` });
			if (normalized.mode === "fresh" || normalized.mode === "keyword") warnings.push({
				code: "unsupported-option", option: "mode", message: "Firecrawl does not guarantee the requested ranking mode",
			});
			return { query: normalized.query, provider: "firecrawl", results, appliedOptions: ["maxResults", ...(normalized.domains === undefined ? [] : ["domains" as const])], warnings,
				...(requestId === undefined ? {} : { requestId }),
				...(rateLimits === undefined ? {} : { usage: { rateLimits } }) };
		},
	};
}
