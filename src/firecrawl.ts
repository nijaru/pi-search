import type { Provider, ProviderCapabilities, ProviderProfile, SearchRequest, SearchResult, SearchWarning } from "./contracts";
import { createProviderError } from "./errors";
import { httpSource, objectValue, optionalString, postJson, type SearchHttpFetch } from "./provider-http";
import { validateSearchRequest } from "./search";

export const FIRECRAWL_SEARCH_ENDPOINT = "https://api.firecrawl.dev/v2/search";
const capabilities: ProviderCapabilities = { keyword: true, excerpts: true };
const profile: ProviderProfile = { auth: "none", costModel: "free", estimatedCostUsd: 0 };

function prepare(request: SearchRequest) {
	const normalized = validateSearchRequest(request);
	// Do not translate hard constraints into best-effort search operators.
	if (normalized.domains !== undefined || normalized.dateRange !== undefined || normalized.social !== undefined
		|| normalized.executionModel !== undefined || normalized.searchContextSize !== undefined
		|| normalized.returnTokenBudget !== undefined || normalized.externalWebAccess !== undefined
		|| normalized.userLocation !== undefined || normalized.searchContentTypes !== undefined || normalized.imageSettings !== undefined) {
		throw createProviderError({ provider: "firecrawl", kind: "unsupported", message: "Firecrawl keyless search supports ordinary web queries only", fallbackSafe: true, retryable: false });
	}
	return normalized;
}

/** Always keyless: never reads account credentials, even when installed alongside the CLI. */
export function createFirecrawlProvider(fetchImpl: SearchHttpFetch = fetch as SearchHttpFetch): Provider {
	return {
		id: "firecrawl", capabilities, profile,
		validateRequest(request) { prepare(request); },
		async search(request, signal) {
			const normalized = prepare(request);
			const { payload, requestId, rateLimits } = await postJson({
				provider: "firecrawl", url: FIRECRAWL_SEARCH_ENDPOINT, headers: {},
				body: { query: normalized.query, limit: normalized.maxResults ?? 10, sources: [{ type: "web" }] },
				signal, fetchImpl,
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
			return { query: normalized.query, provider: "firecrawl", results, appliedOptions: ["maxResults"], warnings,
				...(requestId === undefined ? {} : { requestId }),
				...(rateLimits === undefined ? {} : { usage: { rateLimits } }) };
		},
	};
}
