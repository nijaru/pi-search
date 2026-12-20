import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Provider, ProviderContext, ProviderError, ProviderId, SearchBackend, SearchPlan, SearchRequest } from "./contracts";
import { createProviderError, isProviderError } from "./errors";
import type { BraveCapacityTracker } from "./brave";
import { validateSearchRequest } from "./search";
import { supportsOpenAISearchModel } from "./openai";
import { activeNativeBackend, isNativeBackend, matchesNativeModel } from "./model-selection";

export interface SearchRouterOptions {
	readonly providers: readonly (Provider | "native")[];
	readonly native?: readonly Provider[];
	readonly braveCapacity?: BraveCapacityTracker;
}

export type SearchProviderResolver = (request: SearchRequest, context: ExtensionContext) => SearchPlan;

function unavailable(message: string, provider: ProviderId = "router"): never {
	throw createProviderError({ provider, kind: "unavailable", fallbackSafe: true, message, retryable: false });
}

function unsupportedConstraint(provider: Provider, request: SearchRequest): string | undefined {
	if (request.batch && !provider.capabilities.batch) return "multi-query search";
	if ((request.domains?.include?.length || request.domains?.exclude?.length) && provider.capabilities.domainFilter !== true) return "domain filters";
	if (request.domains?.include?.length && request.domains?.exclude?.length && provider.capabilities.combinedDomainFilters === false) return "combined domain filters";
	if (request.executionModel !== undefined && provider.profile.auth !== "modelRegistry") return "an execution model";
	if (request.dateRange !== undefined && provider.capabilities.dateFilter !== true) return "a date range";
	if (request.social !== undefined) {
		const hasHandles = request.social.includeHandles !== undefined || request.social.excludeHandles !== undefined;
		const needsMedia = request.social.understandImages === true || request.social.understandVideos === true;
		if (provider.capabilities.social !== true) return "social/X constraints";
		if (hasHandles && provider.capabilities.handleFilter !== true) return "social/X handle filters";
		if (request.social.includeHandles !== undefined && request.social.excludeHandles !== undefined && provider.capabilities.combinedHandleFilters !== true) return "combined social/X handle filters";
		if (needsMedia && provider.capabilities.mediaUnderstanding !== true) return "social/X media understanding";
	}
	if (request.searchContextSize !== undefined && provider.capabilities.searchContextSize !== true) return "search context size";
	if (request.returnTokenBudget !== undefined && provider.capabilities.returnTokenBudget !== true) return "a returned-token budget";
	if (request.externalWebAccess !== undefined && provider.capabilities.externalWebAccess !== true) return "live-access selection";
	if (request.userLocation !== undefined && provider.capabilities.userLocation !== true) return "a user location";
	if (request.searchContentTypes !== undefined && provider.capabilities.searchContentTypes !== true) return "content-type selection";
	if (request.imageSettings !== undefined && provider.capabilities.imageSettings !== true) return "image result settings";
	return undefined;
}

function activeBackend(context: ExtensionContext, request: SearchRequest): SearchBackend | undefined {
	const id = context.model === undefined ? undefined : activeNativeBackend(context.model);
	return id === "xai" && request.social !== undefined ? "xai-x" : id;
}

function hasModel(id: ProviderId, context: ExtensionContext, modelId?: string): boolean {
	if (!isNativeBackend(id)) return true;
	return context.modelRegistry.getAvailable().some(model =>
		(modelId === undefined || model.id === modelId) && (id === "openai"
			? supportsOpenAISearchModel(model, modelId !== undefined)
			: matchesNativeModel(id, model)));
}

export function createSearchRouter(options: SearchRouterOptions): SearchProviderResolver {
	const native = new Map(options.native?.map(p => [p.id, p]));
	return (raw, context) => {
		const request = validateSearchRequest(raw);
		const candidates: Provider[] = [];
		const rejections: string[] = [];
		let quota: ProviderError | undefined;
		const selected = new Set<ProviderId>();
		for (const route of options.providers) {
			const active = route === "native" ? activeBackend(context, request) : undefined;
			const provider = route === "native" ? active && native.get(active) : route;
			if (!provider) continue;
			const { id } = provider;
			if (!request.social && (id === "x" || id === "xai-x")) continue;
			const registry = provider.profile.auth === "modelRegistry";
			if (registry && selected.has(id)) continue;
			const modelId = active && !(active === "openai" && !supportsOpenAISearchModel(context.model!))
				? context.model?.id : undefined;
			const bind = (call: SearchRequest) => modelId === undefined ? call : { ...call, executionModel: modelId };
			const call = bind(request);
			const unsupported = unsupportedConstraint(provider, call);
			if (unsupported) {
				rejections.push(`${id} cannot satisfy the requested ${unsupported}`);
				continue;
			}
			try { provider.validateRequest?.(call); }
			catch (error) {
				if (!isProviderError(error) || (error.kind !== "unsupported" && error.kind !== "badRequest")) throw error;
				rejections.push(error.message);
				continue;
			}
			function checkAvailability() {
				if (registry && !hasModel(id, context, modelId)) unavailable(`No available ${id} search model`, id);
				if (id === "brave" && options.braveCapacity?.canAttempt() === false) {
					throw createProviderError({ provider: id, kind: "rateLimit", fallbackSafe: true, retryable: true,
						message: "Brave quota window is exhausted", rateLimits: options.braveCapacity.snapshot() });
				}
			}
			try { checkAvailability(); }
			catch (error) {
				if (!isProviderError(error)) throw error;
				if (error.kind === "rateLimit") quota = error;
				rejections.push(error.message);
				continue;
			}
			if (registry) selected.add(id);
			candidates.push({
				...provider,
				search(call, signal, execution: ProviderContext) {
					checkAvailability();
					return provider.search(bind(call), signal, registry
						? { modelRegistry: execution.modelRegistry, deadline: execution.deadline } : execution);
				},
			});
		}
		const [first, ...rest] = candidates;
		if (!first && quota) throw quota;
		if (!first) {
			const advice = request.batch ? "retry with one query or configure a compatible batch route"
				: "check search.providers, credentials and constraints";
			unavailable(`No eligible search provider; ${advice}${rejections.length ? ": " + rejections.join("; ") : ""}`);
		}
		return { providers: [first, ...rest] };
	};
}
