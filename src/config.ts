import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseRoutes } from "./settings";

type Environment = Readonly<Record<string, string | undefined>>;
type ConfigRecord = Record<string, unknown>;

function record(value: unknown, label: string, allowed: readonly string[]): ConfigRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`pi-search config: ${label} must be an object`);
	const obj = value as ConfigRecord;
	const unknown = Object.keys(obj).find(key => !allowed.includes(key));
	if (unknown !== undefined) throw new Error(`pi-search config: unsupported field ${label}.${unknown}`);
	return obj;
}

export async function loadConfig(agentDir: string, env: Environment) {
	let raw: string | undefined;
	try { raw = await readFile(join(agentDir, "pi-search", "config.json"), "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	for (const name of ["PI_SEARCH_PROVIDER", "PI_SEARCH_MODEL", "PI_SEARCH_FALLBACK_PROVIDERS", "PI_SEARCH_ALLOW_METERED"]) {
		if (env[name] !== undefined) throw new Error(`Remove ${name}; configure search.providers in pi-search/config.json instead`);
	}
	for (const name of ["PI_SEARCH_FIRECRAWL_LOCAL", "PI_SEARCH_ALLOW_REMOTE_EXTRACTION"]) {
		if (env[name] !== undefined) throw new Error(`Remove ${name}; web_fetch HTML extraction is now local only`);
	}
	let routes = parseRoutes();
	if (raw !== undefined) {
		if (Buffer.byteLength(raw, "utf8") > 65_536) throw new Error("pi-search config exceeds 64 KiB");
		let parsed: unknown;
		try { parsed = JSON.parse(raw); } catch { throw new Error("pi-search config: invalid JSON"); }
		const root = record(parsed, "root", ["search", "fetch"]);
		if (root.fetch !== undefined) throw new Error("Remove fetch from pi-search/config.json; web_fetch HTML extraction is now local only");
		if (root.search !== undefined) {
			const search = record(root.search, "search", ["providers", "primary", "executionModel", "fallbacks", "allowMetered"]);
			if (Object.keys(search).some(k => k !== "providers")) throw new Error("Replace legacy search settings with search.providers in pi-search/config.json");
			routes = parseRoutes(search.providers);
		}
	}
	return { routes };
}
