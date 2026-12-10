import { describe, expect, it } from "bun:test";
import { chmodSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FetchRequest } from "./contracts";
import { SafeFetchError } from "./fetch-errors";
import { fetchContent, MAX_FETCH_LENGTH, MAX_FETCH_OFFSET, validateFetchRequest } from "./fetcher";
import type { DirectTransport } from "./direct-transport";
import type { ResponseBody, TransportResponse } from "./ssrf";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

function body(chunks: Array<string | Uint8Array>, onClose?: () => void): ResponseBody {
	return {
		async *[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
		},
		cancel: onClose,
		destroy: onClose,
	};
}

function transportFor(
	content: string,
	contentType = "text/html; charset=utf-8",
	extra: { contentLength?: string; status?: number; body?: ResponseBody } = {},
): DirectTransport {
	return async () => ({
		status: extra.status ?? 200,
		statusText: "OK",
		headers: new Headers({
			"content-type": contentType,
			...(extra.contentLength === undefined ? {} : { "content-length": extra.contentLength }),
		}),
		body: extra.body ?? body([content]),
	});
}

const baseRequest: FetchRequest = { url: "https://example.test/article" };

describe("direct content fetch", () => {
	it("extracts readable HTML locally and reports provenance metadata", async () => {
		const result = await fetchContent(
			baseRequest,
			undefined,
			{
				lookup: publicLookup,
				transport: transportFor("<html><head><title>Ignored title</title></head><body><article><h1>Useful title</h1><p>Readable evidence.</p></article></body></html>"),
				now: () => new Date("2025-01-02T03:04:05.000Z"),
			},
		);
		expect(result).toMatchObject({
			url: "https://example.test/article",
			contentTrust: "untrusted",
			outputFormat: "markdown",
			extraction: "readability",
			status: 200,
			redirectCount: 0,
			fetchedAt: "2025-01-02T03:04:05.000Z",
			truncated: false,
		});
		expect(result.content).toContain("Readable evidence.");
		expect(result.title).toContain("Ignored title");
	});

	it("rejects a late result even when the timeout timer has not fired", async () => {
		await expect(fetchContent(baseRequest, undefined, {
			lookup: publicLookup,
			transport: transportFor("evidence", "text/plain"),
			timeoutMs: 20,
			now: () => {
				const end = performance.now() + 25;
				while (performance.now() < end) { /* simulate synchronous extraction overrun */ }
				return new Date();
			},
		})).rejects.toMatchObject({ kind: "timeout", retryable: true });
	});

	it("preserves server-provided Markdown without HTML extraction", async () => {
		const markdown = await fetchContent(
			{ url: baseRequest.url },
			undefined,
			{ lookup: publicLookup, transport: transportFor("# Heading\n\nEvidence", "text/markdown; charset=utf-8") },
		);
		expect(markdown).toMatchObject({ content: "# Heading\n\nEvidence", outputFormat: "markdown", extraction: "markdown" });
	});

	it("returns text and JSON as plain text without HTML extraction", async () => {
		const text = await fetchContent(
			{ url: baseRequest.url, format: "text" },
			undefined,
			{ lookup: publicLookup, transport: transportFor("hello\nworld", "text/plain") },
		);
		expect(text).toMatchObject({ content: "hello\nworld", outputFormat: "text", extraction: "plain-text" });

		const json = await fetchContent(
			{ url: baseRequest.url },
			undefined,
			{ lookup: publicLookup, transport: transportFor('{"answer":42}', "application/json") },
		);
		expect(json.content).toBe('{"answer":42}');
		expect(json.outputFormat).toBe("text");
	});

	it("falls back to bounded raw HTML when Readability cannot extract", async () => {
		const html = "<html><head><title>Shell</title></head><body><script>document.write('dynamic')</script></body></html>";
		const result = await fetchContent(
			baseRequest,
			undefined,
			{ lookup: publicLookup, transport: transportFor(html) },
		);
		expect(result).toMatchObject({ outputFormat: "html", extraction: "raw", fellBackToRaw: true });
		expect(result.warnings[0]?.code).toBe("raw-fallback");
		expect(result.content).toBe(html);

		await expect(
			fetchContent(
				{ ...baseRequest, allowRawHtmlFallback: false },
				undefined,
				{ lookup: publicLookup, transport: transportFor(html) },
			),
		).rejects.toMatchObject({ kind: "extraction" });
	});

	it("labels successful HTTP access-wall content even without alternate extraction", async () => {
		const result = await fetchContent(baseRequest, undefined, { lookup: publicLookup,
			transport: transportFor("<html><head><title>Access denied</title></head><body><p>Verify that you are human.</p></body></html>") });
		expect(result.warnings).toContainEqual({ code: "partial", message: "Direct HTML appears to be an access wall rather than source evidence." });
	});

	it("only uses opt-in cloud extraction for eligible public HTML and preserves provenance", async () => {
		const originalFetch = globalThis.fetch;
		let calls = 0;
		const shell = "<html><head><title>Shell</title></head><body><script>document.write('dynamic')</script></body></html>";
		globalThis.fetch = (async (url, init) => {
			calls++;
			expect(String(url)).toBe("https://api.firecrawl.dev/v2/scrape");
			expect(init?.redirect).toBe("error");
			expect(new Headers(init?.headers).has("authorization")).toBe(false);
			return new Response(JSON.stringify({ success: true, data: { markdown: "# Rendered evidence", metadata: { url: baseRequest.url, statusCode: 200, title: "Rendered" } } }));
		}) as typeof fetch;
		try {
			const options = { lookup: publicLookup, transport: transportFor(shell) };
			await fetchContent(baseRequest, undefined, options);
			await fetchContent({ url: baseRequest.url + "?token=secret" }, undefined, { ...options, allowRemoteExtraction: true });
			await fetchContent(baseRequest, undefined, { ...options, allowRemoteExtraction: true, transport: transportFor("<html><head><title>Access denied</title></head><body><script></script></body></html>") });
			await expect(fetchContent(baseRequest, undefined, { ...options, allowRemoteExtraction: true, transport: transportFor(shell, "text/html", { status: 403 }) })).rejects.toMatchObject({ kind: "http" });
			expect(calls).toBe(0);
			const result = await fetchContent(baseRequest, undefined, { ...options, allowRemoteExtraction: true });
			expect(calls).toBe(1);
			expect(result).toMatchObject({ extraction: "firecrawl-cloud", content: "# Rendered evidence", url: baseRequest.url, title: "Rendered", contentTrust: "untrusted" });
		} finally { globalThis.fetch = originalFetch; }
	});

	it("rejects a mislabeled PDF after reading its invalid signature and closes the body", async () => {
		let read = false, closed = false;
		const invalidPdf: ResponseBody = {
			...body([], () => { closed = true; }),
			async *[Symbol.asyncIterator]() {
				read = true;
				yield new TextEncoder().encode("not a PDF");
			},
		};
		await expect(fetchContent(baseRequest, undefined, {
			lookup: publicLookup,
			transport: transportFor("", "application/pdf", { body: invalidPdf }),
		})).rejects.toMatchObject({ kind: "extraction", message: expect.stringContaining("valid PDF header") });
		expect(read).toBe(true);
		expect(closed).toBe(true);
	});

	it("uses bounded pdftotext for explicit PDF page limits", async () => {
		const script = join(tmpdir(), `pi-search-pdftotext-${process.pid}-${Date.now()}.sh`);
		writeFileSync(script, "#!/bin/sh\nprintf 'PDF passage\\n'\n");
		chmodSync(script, 0o700);
		try {
			const result = await fetchContent({ ...baseRequest, url: "https://example.test/report.pdf", maxPages: 1 }, undefined, {
				lookup: publicLookup,
				pdfCommand: script,
				transport: transportFor("%PDF-test", "application/pdf"),
			});
			expect(result).toMatchObject({ extraction: "pdf", outputFormat: "text", content: "PDF passage", contentTrust: "untrusted" });
		} finally {
			unlinkSync(script);
		}
	});

	it("does not start consuming a body when cancellation arrives with its headers", async () => {
		const controller = new AbortController();
		let reads = 0, closed = false;
		await expect(fetchContent(baseRequest, controller.signal, {
			lookup: publicLookup,
			transport: async () => {
				controller.abort();
				return { status: 200, statusText: "OK", headers: new Headers({ "content-type": "text/plain" }), body: {
					async *[Symbol.asyncIterator]() { reads++; yield new TextEncoder().encode("must not read"); },
					async cancel() { closed = true; },
				} };
			},
		})).rejects.toMatchObject({ kind: "canceled" });
		expect(reads).toBe(0);
		expect(closed).toBe(true);
	});

	it("enforces actual streamed byte limits without Content-Length", async () => {
		let closed = 0;
		await expect(
			fetchContent(baseRequest, undefined, {
				lookup: publicLookup,
				maxResponseBytes: 5,
				transport: transportFor("", "text/plain", {
					body: body(["12", "345", "6"], () => { closed += 1; }),
				}),
			}),
		).rejects.toMatchObject({ kind: "responseTooLarge" });
		expect(closed).toBeGreaterThan(0);
	});

	it("uses Content-Length as an early rejection but never as the only bound", async () => {
		await expect(
			fetchContent(baseRequest, undefined, {
				lookup: publicLookup,
				maxResponseBytes: 5,
				transport: transportFor("tiny", "text/plain", { contentLength: "6" }),
			}),
		).rejects.toMatchObject({ kind: "responseTooLarge" });
	});

	it("bounds remote-derived titles independently of content length", async () => {
		const title = "t".repeat(100_000);
		const result = await fetchContent(
			baseRequest,
			undefined,
			{ lookup: publicLookup, transport: transportFor(`<html><head><title>${title}</title></head><body><article><p>body</p></article></body></html>`) },
		);
		expect(result.title?.length).toBeLessThanOrEqual(500);
	});

	it("accepts the full fetch output bound and mirrors the offset bound", () => {
		expect(validateFetchRequest({ ...baseRequest, maxLength: 20_000, offset: MAX_FETCH_LENGTH * 2 })).toMatchObject({ maxLength: 20_000, offset: MAX_FETCH_LENGTH * 2 });
		expect(() => validateFetchRequest({ ...baseRequest, maxLength: MAX_FETCH_LENGTH + 1 })).toThrow("outside the supported bound");
		expect(() => validateFetchRequest({ ...baseRequest, offset: MAX_FETCH_OFFSET + 1 })).toThrow("outside the supported bound");
	});

	it("stops paging at the accepted maximum offset", async () => {
		const result = await fetchContent(
			{ ...baseRequest, format: "text", offset: MAX_FETCH_OFFSET - 10, maxLength: 100 },
			undefined,
			{ lookup: publicLookup, transport: transportFor("x".repeat(MAX_FETCH_OFFSET + 100), "text/plain") },
		);
		expect(result.content).toHaveLength(10);
		expect(result.truncated).toBe(true);
		expect(result.nextOffset).toBeUndefined();
		expect(result.warnings).toContainEqual(expect.objectContaining({ message: expect.stringContaining("maximum paging offset") }));
	});

	it("returns bounded pages with offsets and nextOffset", async () => {
		const result = await fetchContent(
			{ ...baseRequest, format: "text", offset: 2, maxLength: 4 },
			undefined,
			{ lookup: publicLookup, transport: transportFor("0123456789", "text/plain") },
		);
		expect(result).toMatchObject({ content: "2345", offset: 2, truncated: true, nextOffset: 6, totalCharacters: 10 });
		expect(result.warnings[0]?.code).toBe("truncated");
	});

	it("honors a non-UTF-8 charset declared by the response", async () => {
		const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9]);
		const result = await fetchContent(
			{ ...baseRequest, format: "text" },
			undefined,
			{ lookup: publicLookup, transport: transportFor("", "text/plain; charset=iso-8859-1", { body: body([latin1]) }) },
		);
		expect(result.content).toBe("café");
	});

	it("never splits a surrogate pair across pages", async () => {
		const content = "A🙂B🙂C";
		const first = await fetchContent(
			{ ...baseRequest, format: "text", maxLength: 2 },
			undefined,
			{ lookup: publicLookup, transport: transportFor(content, "text/plain") },
		);
		expect(first.content).toBe("A");
		expect(first.nextOffset).toBe(1);
		const second = await fetchContent(
			{ ...baseRequest, format: "text", offset: first.nextOffset!, maxLength: 2 },
			undefined,
			{ lookup: publicLookup, transport: transportFor(content, "text/plain") },
		);
		expect(second.content).toBe("🙂");
		expect(`${first.content}${second.content}`).toBe("A🙂");
	});

	it("rejects a page too small for an astral character instead of returning a non-advancing cursor", async () => {
		await expect(fetchContent({ ...baseRequest, maxLength: 1 }, undefined, {
			lookup: publicLookup, transport: transportFor("🙂XYZ", "text/plain"),
		})).rejects.toMatchObject({ kind: "invalidRequest", message: expect.stringContaining("maxLength of at least 2") });
	});
	it("stops at a surrogate pair crossing the maximum paging boundary", async () => {
		const content = "x".repeat(MAX_FETCH_OFFSET - 1) + "🙂tail";
		const result = await fetchContent({ ...baseRequest, offset: MAX_FETCH_OFFSET - 1, maxLength: 2 }, undefined, {
			lookup: publicLookup, transport: transportFor(content, "text/plain"),
		});
		expect(result.content).toBe("");
		expect(result.truncated).toBe(true);
		expect(result.nextOffset).toBeUndefined();
		expect(result.warnings.some((warning) => warning.message.includes("maximum paging offset"))).toBe(true);
	});
	it("advances a caller offset that lands inside a surrogate pair", async () => {
		const result = await fetchContent(
			{ ...baseRequest, format: "text", offset: 2, maxLength: 2 },
			undefined,
			{ lookup: publicLookup, transport: transportFor("A🙂B", "text/plain") },
		);
		expect(result.content).toBe("B");
		expect(result.offset).toBe(3);
	});

	it("distinguishes timeout and caller cancellation", async () => {
		const waiting: DirectTransport = async (_target, init) => new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => reject(new SafeFetchError({ kind: "canceled", message: "aborted" })), { once: true });
		});
		await expect(fetchContent(baseRequest, undefined, { lookup: publicLookup, transport: waiting, timeoutMs: 5 })).rejects.toMatchObject({ kind: "timeout" });

		const controller = new AbortController();
		const pending = fetchContent(baseRequest, controller.signal, { lookup: publicLookup, transport: waiting, timeoutMs: 1_000 });
		controller.abort();
		await expect(pending).rejects.toMatchObject({ kind: "canceled" });
	});

	it("dispatches YouTube URLs to bounded local captions without direct HTTP", async () => {
		const script = join(tmpdir(), `pi-search-ytdlp-${process.pid}-${Date.now()}.sh`);
		writeFileSync(script, "#!/bin/sh\nout=''\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--output\" ]; then shift; out=\"$1\"; fi\n  shift\ndone\nout=$(printf '%s' \"$out\" | sed 's/%(ext)s/vtt/')\nprintf 'WEBVTT\\n\\n00:00.000 --> 00:01.000\\nCaption text\\n' > \"$out\"\n");
		chmodSync(script, 0o700);
		try {
			const result = await fetchContent({ url: "https://youtu.be/abc12345678" }, undefined, { youtubeCommand: script });
			expect(result).toMatchObject({
				url: "https://www.youtube.com/watch?v=abc12345678",
				sourceUrl: "https://youtu.be/abc12345678",
				extraction: "youtube-transcript",
				outputFormat: "text",
				content: "Caption text",
				contentTrust: "untrusted",
			});
		} finally {
			unlinkSync(script);
		}
	});

	it("maps non-success HTTP responses to typed failures", async () => {
		await expect(
			fetchContent(baseRequest, undefined, {
				lookup: publicLookup,
				transport: transportFor("no", "text/plain", { status: 503 }),
			}),
		).rejects.toMatchObject({ kind: "http", status: 503, retryable: true });
	});
});
