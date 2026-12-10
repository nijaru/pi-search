import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { XBrowserAccess, type XBrowserName } from "./x-browser";
import { SafeFetchError } from "./fetch-errors";
import { registerWebFetch } from "./fetch-tool";
import { createFetchSnapshots } from "./fetch-snapshots";
import { loadConfig } from "./config";
import { registerWebSearch } from "./search-tool";
import { createProviderRegistry } from "./provider-registry";

/** Register the evidence tools and their extension-instance resources. */
export default async function (pi: ExtensionAPI): Promise<void> {
	const agentDir = getAgentDir();
	const config = await loadConfig(agentDir, process.env);
	const { firecrawlLocal, allowRemoteExtraction } = config;
	const registry = await createProviderRegistry(agentDir, config);
	const xBrowser = new XBrowserAccess(join(agentDir, "pi-search", "x"));
	const snapshots = createFetchSnapshots();
	const fetcherOptions = { xBrowser, snapshots, firecrawlLocal, allowRemoteExtraction };
	registerWebSearch(pi, registry.route, { availableProviderHints: registry.availableHints, fetcherOptions });
	registerWebFetch(pi, fetcherOptions);
	pi.on("session_shutdown", async () => {
		snapshots.close();
		await Promise.all([registry.shutdown(), xBrowser.shutdown()]);
	});
	pi.registerCommand("search-x", {
		description: "X access: connect [brave|chrome|chromium], disconnect, status, auto, public, or direct",
		handler: async (args, ctx) => {
			try {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const [command = "status", browser = "brave"] = parts;
				if (parts.length > (command === "connect" ? 2 : 1)) throw new SafeFetchError({ kind: "invalidRequest", message: "Unexpected X command arguments" });
				switch (command) {
					case "connect": {
						if (!ctx.hasUI) throw new SafeFetchError({ kind: "extraction", message: "Run /search-x connect in an interactive Pi session to authorize your existing browser" });
						if (!["brave", "chrome", "chromium"].includes(browser)) throw new SafeFetchError({ kind: "invalidRequest", message: "Choose brave, chrome, or chromium" });
						const authorized = await xBrowser.connect(() => ctx.ui.confirm("Use your existing X login", `Allow pi-search to use ${browser} for read-only X extraction? Enable remote debugging in its inspect page and approve its native connection prompt. Only temporary X tabs are used; no browser is launched and no cookies are copied.`), browser as XBrowserName);
						ctx.ui.notify(authorized ? "Browser connected. Automatic X reads now use its existing login; no paid API is used." : "X browser authorization canceled.", "info");
						break;
					}
					case "disconnect":
						await xBrowser.disconnect();
						ctx.ui.notify(`X browser access disabled. Your browser and X login are unchanged. ${await xBrowser.status()}`, "info");
						break;
					case "auto": case "public": case "direct":
						await xBrowser.setMode(command);
						ctx.ui.notify(await xBrowser.status(), "info");
						break;
					case "status": ctx.ui.notify(await xBrowser.status(), "info"); break;
					default: ctx.ui.notify("Usage: /search-x connect [brave|chrome|chromium] | disconnect | status | auto | public | direct", "warning");
				}
			} catch (error) {
				ctx.ui.notify(error instanceof SafeFetchError ? error.message : "X browser operation failed. Check remote debugging and approve the connection in your running browser.", "error");
			}
		},
	});
}
