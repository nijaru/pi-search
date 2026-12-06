import type { ProviderAuthResult, ProviderContext, ProviderHeaders, ProviderId, ProviderModel, SearchProviderHintId, SearchRequest } from "./contracts";
import { createProviderError, isProviderError } from "./errors";

export interface ModelExecution {
	readonly model: ProviderModel;
	readonly auth: Extract<ProviderAuthResult, { readonly ok: true }>;
}

// The router and execution selectors must match the same Pi protocol identity.
const NATIVE_BACKENDS = {
	openai: { provider: "openai", api: "openai-responses" },
	"openai-codex": { provider: "openai-codex", api: "openai-codex-responses" },
	gemini: { provider: "google", api: "google-generative-ai" },
	xai: { provider: "xai", api: "openai-responses" },
	"xai-x": { provider: "xai", api: "openai-responses" },
	anthropic: { provider: "anthropic", api: "anthropic-messages" },
	meta: { provider: "meta", api: "openai-responses" },
} as const satisfies Partial<Record<SearchProviderHintId, Pick<ProviderModel, "provider" | "api">>>;

export type NativeBackendId = keyof typeof NATIVE_BACKENDS;

export function isNativeBackend(id: SearchProviderHintId): id is NativeBackendId {
	return Object.hasOwn(NATIVE_BACKENDS, id);
}

export function matchesNativeModel(id: NativeBackendId, model: Pick<ProviderModel, "provider" | "api">): boolean {
	const backend = NATIVE_BACKENDS[id];
	return model.provider === backend.provider && model.api === backend.api;
}

export function activeNativeBackend(model: Pick<ProviderModel, "provider" | "api">): NativeBackendId | undefined {
	return (Object.keys(NATIVE_BACKENDS) as NativeBackendId[]).find(id => id !== "xai-x" && matchesNativeModel(id, model));
}

interface ModelSelectionOptions {
	readonly searchProvider: NativeBackendId;
	readonly request: SearchRequest;
	readonly context: ProviderContext;
	readonly signal?: AbortSignal;
	/**
	 * Allow compatible registry models without a direct-caller active descriptor
	 * or explicit model pin. Normal search passes registry-only context after
	 * the router has admitted this backend and confirmed model availability.
	 */
	readonly allowRegistryFallback?: boolean;
}

function candidates(options: ModelSelectionOptions): ProviderModel[] {
	const active = options.context.model === undefined ? [] : [options.context.model];
	const registry = options.context.modelRegistry?.getModels?.() ?? [];
	const result: ProviderModel[] = [];
	const seen = new Set<string>();
	for (const model of [...active, ...registry]) {
		if (!matchesNativeModel(options.searchProvider, model) || seen.has(model.id)) continue;
		seen.add(model.id);
		result.push(model);
	}
	return result;
}

/**
 * Resolve an explicit model, a direct caller's descriptor, or an admitted
 * registry model without reading Pi auth state globally. The search router
 * owns backend/spending admission and does not forward its chat descriptor.
 */
export async function selectModelExecution(options: ModelSelectionOptions): Promise<ModelExecution> {
	const registry = options.context.modelRegistry;
	if (registry === undefined) {
		throw createProviderError({ provider: options.searchProvider, kind: "auth", fallbackSafe: true, message: "Pi model authentication is unavailable", retryable: false });
	}
	const available = candidates(options);
	const requested = options.request.executionModel;
	const active = options.context.model;
	const activeMatch = active === undefined
		? undefined
		: available.find((model) => model.provider === active.provider && model.api === active.api && model.id === active.id);
	if (requested !== undefined) {
		const requestedMatch = available.find((model) => model.id === requested);
		if (requestedMatch === undefined) {
			throw createProviderError({
				provider: options.searchProvider,
				kind: "unsupported",
				fallbackSafe: true,
				message: `Model ${requested} is not an available ${options.searchProvider} search model`,
				retryable: false,
			});
		}
		return authenticate(requestedMatch, registry, options);
	}
	if (activeMatch !== undefined) return authenticate(activeMatch, registry, options);
	if (options.allowRegistryFallback === true && available.length > 0) {
		// Try candidates in the registry's own order, independently of the chat
		// model. These are credential checks, not provider requests. Preserve the last
		// auth failure so an unauthenticated registry reports an auth problem,
		// not a misleading model-selection problem.
		let lastAuthError: unknown;
		for (const candidate of available) {
			try {
				return await authenticate(candidate, registry, options);
			} catch (error) {
				if (!isProviderError(error) || error.kind !== "auth") throw error;
				lastAuthError = error;
			}
		}
		if (lastAuthError !== undefined) throw lastAuthError;
	}
	throw createProviderError({
		provider: options.searchProvider,
		kind: "unsupported",
		fallbackSafe: true,
		message: `An explicit executionModel is required when ${options.searchProvider} is not the active model`,
		retryable: false,
	});
}

async function authenticate(model: ProviderModel, registry: NonNullable<ProviderContext["modelRegistry"]>, options: ModelSelectionOptions): Promise<ModelExecution> {
	const execution = await resolveModelExecution(model, registry, options.searchProvider, options.signal);
	if (execution === undefined) {
		throw createProviderError({ provider: options.searchProvider, kind: "auth", fallbackSafe: true, message: `Pi model authentication is not configured for ${model.id}`, retryable: false });
	}
	return execution;
}

/** Resolve credentials and routing; callers own model ordering and unavailable-auth policy. */
export async function resolveModelExecution(model: ProviderModel, registry: NonNullable<ProviderContext["modelRegistry"]>, provider: ProviderId, signal?: AbortSignal): Promise<ModelExecution | undefined> {
	const checkCanceled = () => {
		if (signal?.aborted) throw createProviderError({ provider, kind: "canceled", message: "Search canceled", retryable: false });
	};
	checkCanceled();
	let auth: ProviderAuthResult;
	try {
		auth = await registry.getApiKeyAndHeaders(model);
	} catch (error) {
		checkCanceled();
		throw createProviderError({ provider, kind: "auth", fallbackSafe: true, message: "Pi model authentication could not be resolved", retryable: false, cause: error });
	}
	checkCanceled();
	if (!auth.ok) return;
	// Match Pi request dispatch: adapters build their URL from the execution model.
	return { model: auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model, auth };
}

export interface ModelAuthHeaderOptions {
	/** Google Generative AI uses x-goog-api-key rather than a bearer header. */
	readonly bearerApiKey?: boolean;
}

export function applyProviderHeaders(headers: Headers, source: ProviderHeaders | undefined): void {
	if (source === undefined) return;
	for (const [key, value] of Object.entries(source)) {
		if (value === null) headers.delete(key);
		else headers.set(key, value);
	}
}

/**
 * Whether any source declares a header, including a `null` deletion. An explicit
 * `authorization` entry must win over a bearer synthesized from the API key.
 */
export function hasExplicitHeader(sources: readonly (ProviderHeaders | undefined)[], name: string): boolean {
	const lower = name.toLowerCase();
	return sources.some((source) => source !== undefined && Object.keys(source).some((key) => key.toLowerCase() === lower));
}

export function modelAuthHeaders(execution: ModelExecution, options: ModelAuthHeaderOptions = {}): Headers {
	const headers = new Headers();
	applyProviderHeaders(headers, execution.model.headers);
	applyProviderHeaders(headers, execution.auth.headers);
	if (
		options.bearerApiKey !== false &&
		execution.auth.apiKey !== undefined &&
		execution.auth.apiKey.trim().length > 0 &&
		!hasExplicitHeader([execution.model.headers, execution.auth.headers], "authorization")
	) {
		headers.set("authorization", `Bearer ${execution.auth.apiKey}`);
	}
	return headers;
}
