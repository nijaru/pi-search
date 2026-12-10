import { createAnthropicProvider } from "./anthropic";
import { createBraveProvider, BraveQuotaTracker } from "./brave";
import { createCodexProvider } from "./codex";
import { createDeepSeekProvider } from "./deepseek";
import { createFirecrawlProvider } from "./firecrawl";
import { createExaProvider } from "./exa";
import { createCloudflareProvider, type CloudflareUpstream } from "./cloudflare";
import { createGeminiProvider } from "./gemini";
import { createOpenAIProvider } from "./openai";
import { createParallelProvider } from "./parallel";
import { createMetaProvider } from "./meta";
import { createSearchRouter } from "./router";
import { createXProvider } from "./x";
import { createXAIProvider } from "./xai";
import { loadDirectCredentials, type SecretName } from "./credentials";
import { SEARCH_PROVIDER_HINT_IDS, type Provider } from "./contracts";
import { createProviderError } from "./errors";
import type { loadConfig } from "./config";

/** One extension-instance registry owns direct credentials, quotas and routing. */
export async function createProviderRegistry(agentDir: string, config: Awaited<ReturnType<typeof loadConfig>>) {
	const { preferences, braveFreeOnly, billingPolicy } = config;
	const credentials = await loadDirectCredentials(agentDir);
	let stopped = false;
	// Routing needs adapter metadata at registration, but only a selected direct
	// provider needs its key. Related adapters share the credential source; each
	// initialized adapter and its quota state live for this extension instance.
	function directProvider(name: SecretName, create: (key: string | undefined) => Provider): Provider {
		const metadata = create(undefined);
		let ready: Provider | undefined;
		return {
			id: metadata.id, capabilities: metadata.capabilities, profile: metadata.profile,
			validateRequest: metadata.validateRequest?.bind(metadata),
			async search(request, signal, context) {
				if (signal.aborted || stopped) throw createProviderError({ provider: metadata.id, kind: "canceled", message: "Search canceled", retryable: false });
				if (ready === undefined) {
					let key: string | undefined;
					try { key = await credentials.get(name, signal); }
					catch (error) {
						const canceled = signal.aborted || stopped;
						throw createProviderError({ provider: metadata.id, kind: canceled ? "canceled" : "auth", fallbackSafe: !canceled, message: error instanceof Error ? error.message : "Credential resolution failed", retryable: false });
					}
					// Another call may have finished the shared resolution first.
					if (signal.aborted || stopped) throw createProviderError({ provider: metadata.id, kind: "canceled", message: "Search canceled", retryable: false });
					ready ??= create(key);
				}
				return ready.search(request, signal, context);
			},
		};
	}
	// Brave is a conservative last-resort path: pace starts at 1 RPS and never claims
	// to know the account's billing balance. Set `=0` only with explicit metered
	// opt-in when that pacing is intentionally not wanted.
	const braveCapacity = new BraveQuotaTracker({ minimumIntervalMs: braveFreeOnly ? 1_000 : 0 });
	const brave = directProvider("BRAVE_API_KEY", (apiKey) => createBraveProvider({ apiKey, capacityTracker: braveCapacity }));
	const openai = createOpenAIProvider({ provider: "openai" });
	const codex = createCodexProvider();
	const gemini = createGeminiProvider();
	const xai = createXAIProvider({ tool: "web_search" });
	const xaiX = createXAIProvider({ tool: "x_search" });
	const anthropic = createAnthropicProvider();
	const meta = createMetaProvider();
	const exa = directProvider("EXA_API_KEY", (apiKey) => createExaProvider({ apiKey }));
	const deepseek = directProvider("DEEPSEEK_API_KEY", (apiKey) => createDeepSeekProvider({ apiKey }));
	const cloudflareUpstream = process.env.PI_SEARCH_CLOUDFLARE_PROVIDER;
	const cloudflareAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
	const cloudflareTokenConfigured = credentials.has("CLOUDFLARE_API_TOKEN");
	// Credentials alone do not enable gateway spending or select Ceramic.
	const cloudflareConfigured = ["ceramic", "exa", "linkup"].includes(cloudflareUpstream ?? "")
		&& Boolean(cloudflareAccount?.trim()) && cloudflareTokenConfigured;
	const cloudflareGatewayId = process.env.PI_SEARCH_CLOUDFLARE_GATEWAY_ID;
	const cloudflareByokAlias = process.env.PI_SEARCH_CLOUDFLARE_BYOK_ALIAS;
	const cloudflare = cloudflareConfigured ? directProvider("CLOUDFLARE_API_TOKEN", (apiToken) => createCloudflareProvider({
		upstream: cloudflareUpstream as CloudflareUpstream,
		accountId: cloudflareAccount,
		apiToken,
		gatewayId: cloudflareGatewayId,
		byokAlias: cloudflareByokAlias,
	})) : undefined;
	const parallel = directProvider("PARALLEL_API_KEY", (apiKey) => createParallelProvider({ apiKey }));
	const x = directProvider("X_API_BEARER_TOKEN", (bearerToken) => createXProvider({ bearerToken }));
	// One configured registry owns both dispatch and the exposed provider hints.
	const providers = [
		openai, codex, gemini, xai, xaiX, anthropic, meta, createFirecrawlProvider(),
		...(credentials.has("EXA_API_KEY") ? [exa] : []),
		...(credentials.has("DEEPSEEK_API_KEY") ? [deepseek] : []),
		...(credentials.has("BRAVE_API_KEY") ? [brave] : []),
		...(cloudflare === undefined ? [] : [cloudflare]),
		...(credentials.has("PARALLEL_API_KEY") ? [parallel] : []),
		...(credentials.has("X_API_BEARER_TOKEN") ? [x] : []),
	];
	const route = createSearchRouter({
		providers,
		...preferences,
		braveFreeCapacityConfigured: braveFreeOnly,
		braveCapacity,
		billingPolicy,
	});
	const availableHints = SEARCH_PROVIDER_HINT_IDS.filter(id => providers.some(provider => provider.id === id));
	return { route, availableHints, async shutdown() { stopped = true; await credentials.shutdown(); } };
}
