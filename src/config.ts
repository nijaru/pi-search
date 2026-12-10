import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { searchPreferences } from "./settings";

type Environment = Readonly<Record<string, string | undefined>>;
type ConfigRecord = Record<string, unknown>;

function record(value: unknown, label: string, allowed: readonly string[]): ConfigRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`pi-search config: ${label} must be an object`);
	const obj = value as ConfigRecord;
	if (Object.keys(obj).some(key => !allowed.includes(key))) throw new Error(`pi-search config: unsupported field in ${label}`);
	return obj;
}

function string(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim() || value.includes(",")) throw new Error(`pi-search config: invalid ${label}`);
	return value;
}

function bool(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new Error(`pi-search config: ${label} must be boolean`);
	return value;
}

/** User configuration only. Existing env settings remain explicit overrides. */
export async function loadConfig(agentDir: string, env: Environment) {
	let raw: string | undefined;
	try { raw = await readFile(join(agentDir, "pi-search", "config.json"), "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	const defaults: Record<string, string> = {};
	if (raw !== undefined) {
		if (Buffer.byteLength(raw, "utf8") > 65_536) throw new Error("pi-search config exceeds 64 KiB");
		let parsed: unknown;
		try { parsed = JSON.parse(raw); } catch { throw new Error("pi-search config: invalid JSON"); }
		const root = record(parsed, "root", ["search", "fetch"]);
		if (root.fetch !== undefined) {
			const fetch = record(root.fetch, "fetch", ["firecrawlLocal", "allowRemoteExtraction"]);
			if (fetch.firecrawlLocal !== undefined) defaults.PI_SEARCH_FIRECRAWL_LOCAL = bool(fetch.firecrawlLocal, "fetch.firecrawlLocal") ? "1" : "0";
			if (fetch.allowRemoteExtraction !== undefined) defaults.PI_SEARCH_ALLOW_REMOTE_EXTRACTION = bool(fetch.allowRemoteExtraction, "fetch.allowRemoteExtraction") ? "1" : "0";
		}
		if (root.search !== undefined) {
			const search = record(root.search, "search", ["primary", "executionModel", "fallbacks", "allowMetered", "preferFree", "braveFreeOnly"]);
			if (search.primary !== undefined) defaults.PI_SEARCH_PROVIDER = string(search.primary, "search.primary");
			if (search.executionModel !== undefined) defaults.PI_SEARCH_MODEL = string(search.executionModel, "search.executionModel");
			if (search.fallbacks !== undefined) {
				if (!Array.isArray(search.fallbacks)) throw new Error("pi-search config: search.fallbacks must be an array");
				defaults.PI_SEARCH_FALLBACK_PROVIDERS = search.fallbacks.map(x => string(x, "search.fallbacks")).join(",");
			}
			if (search.allowMetered !== undefined) defaults.PI_SEARCH_ALLOW_METERED = bool(search.allowMetered, "search.allowMetered") ? "1" : "0";
			if (search.preferFree !== undefined) defaults.PI_SEARCH_PREFER_FREE = bool(search.preferFree, "search.preferFree") ? "1" : "0";
			if (search.braveFreeOnly !== undefined) defaults.PI_SEARCH_BRAVE_FREE_ONLY = bool(search.braveFreeOnly, "search.braveFreeOnly") ? "1" : "0";
		}
	}
	// Validate file settings independently so environment overrides do not hide invalid config.
	searchPreferences(defaults);
	const merged = { ...defaults, ...env };
	return {
		preferences: searchPreferences(merged),
		firecrawlLocal: merged.PI_SEARCH_FIRECRAWL_LOCAL === "1",
		allowRemoteExtraction: merged.PI_SEARCH_ALLOW_REMOTE_EXTRACTION === "1",
		braveFreeOnly: merged.PI_SEARCH_BRAVE_FREE_ONLY !== "0",
		billingPolicy: merged.PI_SEARCH_ALLOW_METERED !== undefined && merged.PI_SEARCH_ALLOW_METERED !== "1" ? "free-only" as const
			: merged.PI_SEARCH_PREFER_FREE === "1" ? "prefer-free" as const : "allow-configured-metered" as const,
	};
}
