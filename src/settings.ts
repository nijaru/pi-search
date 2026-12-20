import { defaultKeys, validCredential, type SecretName } from "./credentials";
import { SEARCH_BACKENDS } from "./contracts";
import { PARALLEL_PRODUCTS } from "./parallel";

const products = [
	"native", ...PARALLEL_PRODUCTS.map(mode => `parallel/${mode}` as const), "exa/lite", "exa/auto",
	...SEARCH_BACKENDS.filter(id => id !== "parallel" && id !== "exa"),
] as const;
type Product = typeof products[number];
export interface SearchRoute {
	readonly provider: Product;
	readonly credential?: SecretName;
}

export function parseRoutes(value: unknown = ["native"]): SearchRoute[] {
	if (!Array.isArray(value) || !value.length) throw new Error("search.providers must be a nonempty array");
	const seen = new Set<string>();
	return value.map((entry: unknown, i) => {
		const label = `search.providers[${i}]`;
		const item = typeof entry === "string" ? { provider: entry } : entry;
		if (!item || typeof item !== "object" || Array.isArray(item) || !("provider" in item)
			|| (typeof entry !== "string" && !("credential" in item))
			|| Object.keys(item).some(k => k !== "provider" && k !== "credential")) throw new Error(`Invalid ${label}`);
		const provider = products.find(p => p === item.provider);
		if (!provider) throw new Error(`Unknown product in ${label}; use e.g. native, parallel/fast or exa/lite`);
		const backend = provider.split("/")[0]!;
		const defaultKey = Object.hasOwn(defaultKeys, backend) ? defaultKeys[backend as keyof typeof defaultKeys] : undefined;
		const credential = "credential" in item ? item.credential : undefined;
		if (credential !== undefined && (!defaultKey || typeof credential !== "string"
			|| !credential.startsWith(backend.toUpperCase() + "_") || !validCredential(credential))) {
			throw new Error(`Invalid credential for ${label}; use a provider-specific key name`);
		}
		const identity = provider + ":" + (credential ?? defaultKey ?? "");
		if (seen.has(identity)) throw new Error(`Duplicate route in ${label}`);
		seen.add(identity);
		return { provider, credential };
	});
}
