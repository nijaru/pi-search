import { createAnthropicProvider } from "./anthropic";
import { createBraveProvider, BraveQuotaTracker } from "./brave";
import { createCodexProvider } from "./codex";
import { createDeepSeekProvider } from "./deepseek";
import { createFirecrawlProvider } from "./firecrawl";
import { createExaProvider } from "./exa";
import { createCloudflareProvider, type CloudflareUpstream } from "./cloudflare";
import { createGeminiProvider } from "./gemini";
import { createOpenAIProvider } from "./openai";
import { createParallelProvider, PARALLEL_PRODUCTS } from "./parallel";
import { createMetaProvider } from "./meta";
import { createSearchRouter } from "./router";
import { createXProvider } from "./x";
import { createXAIProvider } from "./xai";
import { defaultKeys, loadDirectCredentials, type SecretName } from "./credentials";
import type { Provider } from "./contracts";
import { createProviderError, isProviderError } from "./errors";
import type { loadConfig } from "./config";

/** One extension-instance registry owns direct credentials, quotas and routing. */
export async function createProviderRegistry(agentDir: string, config: Awaited<ReturnType<typeof loadConfig>>) {
	const { routes } = config;
	const credentials = await loadDirectCredentials(agentDir);
	let stopped = false;
	// Products can share a credential. Honor explicit server delays without
	// guessing when an account refreshes or a balance reservation expires.
	const retryAt = new Map<SecretName, number>();
	// Routing needs adapter metadata at registration, but only a selected direct
	// provider needs its key. Related adapters share the credential source; each
	// initialized adapter and its quota state live for this extension instance.
	function directProvider(name: SecretName, create: (key: string | undefined) => Provider): Provider {
		const metadata = create(undefined);
		let ready: Provider | undefined;
		return {
			id: metadata.id, capabilities: metadata.capabilities, profile: metadata.profile,
			validateRequest: metadata.validateRequest?.bind(metadata),
			checkAvailability() {
				if (metadata.id === "brave" && !braveCapacity.canAttempt()) {
					const rateLimits = braveCapacity.snapshot();
					throw createProviderError({ provider: metadata.id, kind: "rateLimit", retryable: true, fallbackSafe: true,
						message: "Brave quota window is exhausted", rateLimits, retryAfterMs: rateLimits?.retryAfterMs });
				}
				const remaining = (retryAt.get(name) ?? 0) - Date.now();
				if (remaining > 0) throw createProviderError({
					provider: metadata.id, kind: "rateLimit", retryAfterMs: remaining, retryable: true, fallbackSafe: true,
					message: `${metadata.id} search is waiting for the previous Retry-After window`,
				});
			},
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
				try { return await ready.search(request, signal, context); }
				catch (error) {
					if (metadata.id !== "brave" && isProviderError(error) && error.kind === "rateLimit"
						&& error.retryAfterMs !== undefined && error.retryAfterMs > 0) {
						retryAt.set(name, Math.max(retryAt.get(name) ?? 0, Date.now() + error.retryAfterMs));
					}
					throw error;
				}
			},
		};
	}
	// Brave pacing is independent of billing admission and does not prove free capacity.
	const braveCapacity = new BraveQuotaTracker({ minimumIntervalMs: 1_000 });
	const native = [
		createOpenAIProvider({ provider: "openai" }), createCodexProvider(), createGeminiProvider(),
		createXAIProvider({ tool: "web_search" }), createXAIProvider({ tool: "x_search" }),
		createAnthropicProvider(), createMetaProvider(),
	];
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
	const providers: (Provider | "native")[] = [];
	for (const { provider, credential } of routes) {
		function add(backend: keyof typeof defaultKeys, create: (key: string | undefined) => Provider) {
			const name = credential ?? defaultKeys[backend];
			if (credentials.has(name)) providers.push(directProvider(name, create));
		}
		const product = PARALLEL_PRODUCTS.find(mode => provider === `parallel/${mode}`);
		if (product) {
			add("parallel", apiKey => createParallelProvider({ apiKey, product }));
			continue;
		}
		switch (provider) {
			case "native": providers.push("native"); break;
			case "firecrawl": providers.push(createFirecrawlProvider()); break;
			case "cloudflare": if (cloudflare) providers.push(cloudflare); break;
			case "brave": add("brave", apiKey => createBraveProvider({ apiKey, capacityTracker: braveCapacity })); break;
			case "deepseek": add("deepseek", apiKey => createDeepSeekProvider({ apiKey })); break;
			case "x": add("x", bearerToken => createXProvider({ bearerToken })); break;
			case "exa/lite": case "exa/auto":
				add("exa", apiKey => createExaProvider({ apiKey, product: provider === "exa/lite" ? "lite" : "auto" }));
				break;
			default: {
				const adapter = native.find(p => p.id === provider);
				if (!adapter) throw new Error(`Missing native adapter for ${provider}`);
				providers.push(adapter);
			}
		}
	}
	const route = createSearchRouter({ providers, native });
	const supportsBatch = providers.some(p => p !== "native" && p.capabilities.batch);
	return { route, supportsBatch, async shutdown() { stopped = true; await credentials.shutdown(); } };
}
