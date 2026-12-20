import type {
	Provider,
	ProviderCapabilities,
	ProviderContext,
	ProviderModel,
	ProviderProfile,
	SearchOption,
	SearchRequest,
	SearchResponse,
	SearchResult,
	SearchWarning,
} from "./contracts";
import { createProviderError } from "./errors";
import { executeGroundedSearch, tokenUsage } from "./grounding";
import { httpSource, objectValue, optionalString, type SearchHttpFetch } from "./provider-http";
import { hasExplicitHeader, modelAuthHeaders, type ModelExecution } from "./model-selection";
import { validateSearchRequest } from "./search";
import { searchExcerpt } from "./search-excerpt";
import { trimUrlPunctuation } from "./url-text";

export const CODEX_SEARCH_ENDPOINT = "https://chatgpt.com/backend-api/codex/alpha/search";
export const DEFAULT_CODEX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CODEX_ANSWER_LENGTH = 8_000;
const MAX_CODEX_SOURCE_LENGTH = 8_192;

export interface CodexAdapterOptions {
	readonly endpoint?: string;
	readonly fetchImpl?: SearchHttpFetch;
	readonly maxResponseBytes?: number;
}

const capabilities: ProviderCapabilities = {
	domainFilter: true,
	searchContextSize: true,
	externalWebAccess: true,
	userLocation: true,
	searchContentTypes: true,
	imageSettings: true,
};

const profile: ProviderProfile = {
	auth: "modelRegistry",
	costModel: "unknown",
};

export interface CodexRequestPlan {
	readonly body: Record<string, unknown>;
	readonly appliedOptions: readonly SearchOption[];
	readonly warnings: readonly SearchWarning[];
}

function endpointFor(model: ProviderModel, override?: string): string {
	const candidate = override ?? (model.baseUrl.trim().length > 0 ? model.baseUrl : CODEX_SEARCH_ENDPOINT);
	let url: URL;
	try {
		url = new URL(candidate);
	} catch (error) {
		throw createProviderError({ provider: "openai-codex", kind: "badRequest", message: "Codex search endpoint is not a valid URL", retryable: false, cause: error });
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw createProviderError({ provider: "openai-codex", kind: "badRequest", message: "Codex search endpoint must use HTTP or HTTPS", retryable: false });
	}
	const path = url.pathname.replace(/\/+$/, "");
	if (path.endsWith("/alpha/search")) return url.toString();
	const basePath = path.endsWith("/responses") ? path.slice(0, -"/responses".length) : path;
	if (basePath.endsWith("/codex")) url.pathname = `${basePath}/alpha/search`;
	else if (basePath.endsWith("/backend-api")) url.pathname = `${basePath}/codex/alpha/search`;
	else url.pathname = `${basePath}/alpha/search`;
	return url.toString();
}

function userLocation(value: SearchRequest["userLocation"]): Record<string, unknown> | undefined {
	if (value === undefined) return undefined;
	return {
		type: value.type,
		...(value.country === undefined ? {} : { country: value.country }),
		...(value.region === undefined ? {} : { region: value.region }),
		...(value.city === undefined ? {} : { city: value.city }),
		...(value.timezone === undefined ? {} : { timezone: value.timezone }),
	};
}

function buildSettings(request: SearchRequest): Record<string, unknown> | undefined {
	const filters = {
		...(request.domains?.include?.length ? { allowed_domains: [...request.domains.include] } : {}),
		...(request.domains?.exclude?.length ? { blocked_domains: [...request.domains.exclude] } : {}),
	};
	const imageSettings = request.imageSettings === undefined ? undefined : {
		...(request.imageSettings.maxResults === undefined ? {} : { max_results: request.imageSettings.maxResults }),
		...(request.imageSettings.caption === undefined ? {} : { caption: request.imageSettings.caption }),
	};
	const location = userLocation(request.userLocation);
	const settings = {
		...(request.searchContextSize === undefined ? {} : { search_context_size: request.searchContextSize }),
		...(Object.keys(filters).length === 0 ? {} : { filters }),
		...(location === undefined ? {} : { user_location: location }),
		...(imageSettings === undefined ? {} : { image_settings: imageSettings }),
		...(request.externalWebAccess === undefined ? {} : { external_web_access: request.externalWebAccess }),
	};
	return Object.keys(settings).length === 0 ? undefined : settings;
}

export function buildCodexRequest(request: SearchRequest): CodexRequestPlan {
	const normalized = validateSearchRequest(request);
	if (normalized.dateRange !== undefined || normalized.social !== undefined) {
		throw createProviderError({ provider: "openai-codex", kind: "unsupported", message: "Codex standalone search does not expose exact date-range or dedicated social/X constraints", retryable: false });
	}
	if (normalized.returnTokenBudget !== undefined) {
		throw createProviderError({ provider: "openai-codex", kind: "unsupported", message: "Codex standalone search does not expose return-token-budget control", retryable: false });
	}
	const warnings: SearchWarning[] = [];
	if (normalized.mode === "keyword") warnings.push({ code: "unsupported-option", option: "mode", message: "Codex standalone search is semantic and does not guarantee keyword-only ranking" });
	if (normalized.mode === "fresh") warnings.push({ code: "unsupported-option", option: "mode", message: "Codex standalone search can use current sources but does not guarantee a freshness-only ranking" });
	const contentTypes = normalized.searchContentTypes ?? ["text"];
	const commands: Record<string, unknown> = {};
	if (contentTypes.includes("text")) commands.search_query = [{
		q: normalized.query,
		...(normalized.mode === "fresh" ? { recency: 7 } : {}),
		...(normalized.domains?.include?.length ? { domains: [...normalized.domains.include] } : {}),
	}];
	if (contentTypes.includes("image")) commands.image_query = [{ q: normalized.query }];
	const settings = buildSettings(normalized);
	const appliedOptions: SearchOption[] = ["maxResults", "mode"];
	if (normalized.domains?.include?.length || normalized.domains?.exclude?.length) appliedOptions.push("domains");
	if (normalized.searchContextSize !== undefined) appliedOptions.push("searchContextSize");
	if (normalized.userLocation !== undefined) appliedOptions.push("userLocation");
	if (normalized.searchContentTypes !== undefined) appliedOptions.push("searchContentTypes");
	if (normalized.imageSettings !== undefined) appliedOptions.push("imageSettings");
	if (normalized.externalWebAccess !== undefined) appliedOptions.push("externalWebAccess");
	return {
		body: {
			id: `pi-search-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
			model: "",
			input: normalized.query,
			commands,
			...(settings === undefined ? {} : { settings }),
			max_output_tokens: 2_048,
		},
		appliedOptions,
		warnings,
	};
}

function sourceFromRecord(value: unknown, query: string): SearchResult | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const rawUrl = record.url ?? record.image_url ?? record.source_website_url;
	const parsed = httpSource(rawUrl, "openai-codex");
	if (parsed === undefined || parsed.url.length > MAX_CODEX_SOURCE_LENGTH) return undefined;
	const sourcePage = httpSource(record.source_website_url, "openai-codex");
	const title = optionalString(record.title ?? record.caption, 500);
	const excerpt = optionalString(record.snippet, 4_000) ?? optionalString(record.text, 4_000)
		?? optionalString(record.description, 4_000) ?? optionalString(record.caption, 4_000);
	const publishedAt = optionalString(record.published_at ?? record.published_date, 100);
	const sourceId = optionalString(record.ref_id ?? record.id ?? record.source_id, 500);
	return {
		url: parsed.url,
		...(title === undefined ? {} : { title }),
		domain: parsed.domain,
		// Standalone search mixes snippets, descriptions, text, and captions.
		...searchExcerpt(excerpt, "provider-text"),
		...(publishedAt === undefined ? {} : { publishedAt }),
		provider: "openai-codex",
		searchQuery: query,
		...(sourceId === undefined ? {} : { sourceId }),
		...(sourcePage === undefined || sourcePage.url === parsed.url ? {} : { sourcePageUrl: sourcePage.url }),
	};
}


function urlsFromText(text: string): readonly string[] {
	return [...text.matchAll(/https?:\/\/[^\s<>\]]+/gi)]
		.map((match) => trimUrlPunctuation(match[0]!))
		.filter((url) => url.length > 0);
}

function normalizeCodexResponse(payload: unknown, request: SearchRequest): SearchResponse {
	const normalized = validateSearchRequest(request);
	const root = objectValue(payload, "response", "openai-codex");
	const answerText = optionalString(root.output, MAX_CODEX_ANSWER_LENGTH) ?? "";
	const rawResults = Array.isArray(root.results) ? root.results : [];
	const results: SearchResult[] = [];
	const byUrl = new Map<string, SearchResult>();
	for (const value of rawResults) {
		const result = sourceFromRecord(value, normalized.query);
		if (result !== undefined) {
			if (!byUrl.has(result.url)) byUrl.set(result.url, result);
			results.push(result);
		}
	}
	const cited = new Map<string, SearchResult>();
	for (const url of urlsFromText(answerText)) {
		const parsed = httpSource(url, "openai-codex");
		if (parsed === undefined) continue;
		let result = byUrl.get(parsed.url);
		if (!result) {
			result = { url: parsed.url, domain: parsed.domain, provider: "openai-codex", searchQuery: normalized.query };
			byUrl.set(parsed.url, result);
			results.push(result);
		}
		cited.set(parsed.url, result);
	}
	const requestId = optionalString(root.id, 500);
	const rawUsage = root.usage !== null && typeof root.usage === "object" && !Array.isArray(root.usage)
		? root.usage as Record<string, unknown> : undefined;
	const usage = tokenUsage(rawUsage?.input_tokens, rawUsage?.output_tokens, rawUsage?.total_tokens);
	if (results.length === 0) throw createProviderError({ provider: "openai-codex", kind: "malformed", message: "Codex standalone search returned no inspectable HTTP sources", retryable: false, requestId, usage });
	// The shared cleanup filters these candidates before applying maxResults.
	const byRef = new Map(results.flatMap((result) => result.sourceId === undefined ? [] : [[result.sourceId, result] as const]));
	for (const ref of answerText.matchAll(/\bturn\d+(?:search|image)\d+\b/g)) {
		const result = byRef.get(ref[0]);
		if (result !== undefined) cited.set(result.url, result);
	}
	const citations = [...cited.values()].map(({ url, title, sourceId }) => ({ url, title, sourceId }));
	const answer = normalized.answerMode !== "evidence" && answerText.length > 0 && citations.length > 0
		? { text: answerText, contentTrust: "untrusted" as const, provider: "openai-codex" as const, citations }
		: undefined;
	if (answer) results.sort((a, b) => Number(cited.has(b.url)) - Number(cited.has(a.url)));
	return {
		query: normalized.query,
		results,
		...(answer === undefined ? {} : { answer }),
		provider: "openai-codex",
		appliedOptions: [],
		warnings: [],
		...(requestId === undefined ? {} : { requestId }),
		...(usage === undefined ? {} : { usage }),
	};
}

function codexHeaders(execution: ModelExecution): Readonly<Record<string, string>> {
	const headers = modelAuthHeaders(execution);
	if (!headers.get("authorization")?.trim()) {
		throw createProviderError({ provider: "openai-codex", kind: "auth", fallbackSafe: true, message: "Codex authentication returned no token", retryable: false });
	}
	const parts = headers.get("authorization")!.replace(/^Bearer\s+/i, "").split(".");
	if (parts.length === 3 && parts[1] !== undefined) {
		try {
			const decoded = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "="), "base64").toString("utf8")) as Record<string, unknown>;
			const auth = decoded["https://api.openai.com/auth"];
			if (auth !== null && typeof auth === "object" && !Array.isArray(auth)) {
				const accountId = optionalString((auth as Record<string, unknown>).chatgpt_account_id, 500);
				if (accountId !== undefined && !hasExplicitHeader([execution.model.headers, execution.auth.headers], "chatgpt-account-id")) headers.set("chatgpt-account-id", accountId);
			}
		} catch {
			// The backend may authenticate non-JWT tokens through headers alone.
		}
	}
	headers.set("originator", "pi");
	headers.set("accept", "application/json");
	headers.set("content-type", "application/json");
	return Object.fromEntries(headers.entries());
}

export class CodexProvider implements Provider {
	readonly id = "openai-codex" as const;
	readonly capabilities = capabilities;
	readonly profile = profile;
	private readonly endpoint?: string;
	private readonly fetchImpl: SearchHttpFetch;
	private readonly maxResponseBytes: number;

	constructor(options: CodexAdapterOptions = {}) {
		this.endpoint = options.endpoint;
		this.fetchImpl = options.fetchImpl ?? (fetch as SearchHttpFetch);
		this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_CODEX_RESPONSE_BYTES;
		if (!Number.isInteger(this.maxResponseBytes) || this.maxResponseBytes < 1) throw new Error("Codex maxResponseBytes must be a positive integer");
	}

	async search(request: SearchRequest, signal: AbortSignal, context: ProviderContext): Promise<SearchResponse> {
		const normalized = validateSearchRequest(request);
		const plan = buildCodexRequest(normalized);
		return executeGroundedSearch({
			provider: this.id,
			request: normalized,
			signal,
			context,
			fetchImpl: this.fetchImpl,
			maxResponseBytes: this.maxResponseBytes,
			endpointFor: (model) => endpointFor(model, this.endpoint),
			headersFor: codexHeaders,
			plan,
			normalize: normalizeCodexResponse,
		});
	}
}

export function createCodexProvider(options: CodexAdapterOptions = {}): CodexProvider {
	return new CodexProvider(options);
}
