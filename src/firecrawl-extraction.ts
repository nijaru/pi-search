import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { readBoundedResponseText, cancelResponseBody } from "./http";
import { SafeFetchError } from "./fetch-errors";
import { validateRemoteUrl, type Lookup } from "./ssrf";

export interface FirecrawlExtractionOptions {
	readonly firecrawlLocal?: boolean;
	readonly allowRemoteExtraction?: boolean;
}

interface ScrapeResult {
	readonly content: string;
	readonly title?: string;
	readonly url: string;
	readonly status: number;
	readonly bytesRead: number;
	readonly extraction: "firecrawl-local" | "firecrawl-cloud";
	readonly partial: boolean;
}

function failed(message: string): SafeFetchError {
	return new SafeFetchError({ kind: "extraction", message });
}

/** Conservative evidence assessment; short, valid documents are not failures. */
export function isAccessWall(text: string): boolean {
	return /^(?:#{1,6}\s*)?(?:access denied|forbidden|just a moment|verify (?:that )?you are human|sign in to continue|log in to continue|subscribe to continue|captcha|attention required)\b/i.test(text.trim().slice(0, 300));
}

export function needsHtmlExtraction(content: string, rawFallback: boolean): boolean {
	const trimmed = content.trim();
	return rawFallback || !trimmed || (trimmed.length < 600 && /(?:enable javascript|javascript (?:is required|must be enabled)|requires javascript)/i.test(trimmed));
}

/** Own the subprocess and process group; never invoke a shell or inherit cloud credentials. */
async function localScrape(url: string, maxBytes: number, timeoutMs: number, signal: AbortSignal): Promise<string> {
	if (process.platform !== "darwin" && process.platform !== "linux") throw failed("Firecrawl Local is supported on macOS and Linux only");
	if (signal.aborted) throw new SafeFetchError({ kind: "canceled", message: "Fetch canceled" });
	const directory = await mkdtemp(join(tmpdir(), "pi-search-firecrawl-"));
	try {
		if (signal.aborted) throw new SafeFetchError({ kind: "canceled", message: "Fetch canceled" });
		return await new Promise<string>((resolve, reject) => {
			const child = spawn("firecrawl-local", ["scrape", "--public-only", "--format", "markdown", "--timeout", String(Math.max(1, Math.floor(timeoutMs))), url], {
				cwd: directory, detached: true, stdio: ["ignore", "pipe", "ignore"],
				env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: directory, FIRECRAWL_CLOUD: "off",
					FIRECRAWL_LOCAL_HOME: directory, FIRECRAWL_CLI_CREDENTIALS: join(directory, "no-credentials.json") },
			});
			const chunks: Buffer[] = [];
			let size = 0;
			let failure: SafeFetchError | undefined;
			let settled = false;
			let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (code: number | null) => {
				if (settled) return;
				settled = true;
				if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
				signal.removeEventListener("abort", onAbort);
				if (failure) reject(failure);
				else if (code !== 0) reject(failed("Firecrawl Local did not complete successfully"));
				else resolve(Buffer.concat(chunks).toString("utf8"));
			};
			const terminate = (error: SafeFetchError) => {
				if (settled || failure !== undefined) return;
				failure = error;
				if (child.pid !== undefined) {
					try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } }
				}
				cleanupTimer = setTimeout(() => { child.stdout.destroy(); child.unref(); finish(null); }, 1_000);
			};
			const onAbort = () => terminate(new SafeFetchError({ kind: "canceled", message: "Fetch canceled" }));
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
			child.stdout.on("data", (chunk: Buffer) => {
				if (failure) return;
				size += chunk.byteLength;
				if (size > maxBytes) { terminate(new SafeFetchError({ kind: "responseTooLarge", message: "Firecrawl Local output exceeds the configured byte limit" })); return; }
				chunks.push(chunk);
			});
			child.once("error", () => terminate(failed("Could not start Firecrawl Local")));
			child.once("close", finish);
		});
	} finally {
		await rm(directory, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function cloudScrape(url: string, maxBytes: number, timeoutMs: number, signal: AbortSignal): Promise<string> {
	const target = new URL(url);
	if (target.protocol !== "https:" || target.search || target.hash || target.port) throw failed("Cloud extraction only accepts ordinary HTTPS URLs without query, fragment, or custom port");
	const response = await fetch("https://api.firecrawl.dev/v2/scrape", {
		method: "POST", redirect: "error", signal,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent: true, timeout: Math.max(1, Math.floor(timeoutMs)) }),
	});
	if (!response.ok) {
		await cancelResponseBody(response);
		throw failed("Firecrawl Cloud rejected the extraction");
	}
	return readBoundedResponseText(response, maxBytes, signal);
}

function object(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The direct fetch must already have established an eligible public HTML response. */
export async function extractWithFirecrawl(
	url: string, options: FirecrawlExtractionOptions & { readonly lookup?: Lookup },
	maxBytes: number, timeoutMs: number, signal: AbortSignal,
): Promise<ScrapeResult> {
	await validateRemoteUrl(url, { lookup: options.lookup, signal });
	// No automatic cloud escalation after an unknown local failure. Explicitly
	// choose one fallback; the local binary itself is forbidden to forward.
	const local = options.firecrawlLocal === true;
	if (!local && options.allowRemoteExtraction !== true) throw failed("Firecrawl extraction is not enabled");
	const raw = local ? await localScrape(url, maxBytes, timeoutMs, signal) : await cloudScrape(url, maxBytes, timeoutMs, signal);
	let root: Record<string, unknown> | undefined;
	try { root = object(JSON.parse(raw)); } catch { throw failed("Firecrawl returned invalid JSON"); }
	const data = object(root?.data);
	const metadata = object(data?.metadata);
	const status = metadata?.statusCode;
	const finalUrl = metadata?.url;
	const content = data?.markdown;
	if (root?.success !== true || data?.blocked === true || metadata?.blocked === true || typeof metadata?.error === "string" && metadata.error.trim().length > 0 ||
		(local && (data?.source === "firecrawl-cloud" || metadata?.source === "firecrawl-cloud")) ||
		typeof content !== "string" || needsHtmlExtraction(content, false) || isAccessWall(content) ||
		(typeof metadata?.title === "string" && isAccessWall(metadata.title)) ||
		typeof status !== "number" || !Number.isInteger(status) || status < 200 || status >= 300 ||
		typeof finalUrl !== "string") throw failed("Firecrawl returned no usable, attributable public page");
	const final = await validateRemoteUrl(finalUrl, { lookup: options.lookup, signal });
	const title = typeof metadata?.title === "string" ? metadata.title : undefined;
	return { content, title, url: final.url.href, status, bytesRead: Buffer.byteLength(raw),
		extraction: local ? "firecrawl-local" : "firecrawl-cloud", partial: typeof data?.warning === "string" && data.warning.trim().length > 0 };
}
