import { expect, test } from "bun:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";

async function extract(sourceText: string, format = "markdown", readable = true) {
	const worker = new Worker(new URL("./fetch-extractor-worker.mjs", import.meta.url));
	try {
		worker.postMessage({ sourceText, mimeType: "text/html", request: { url: "https://example.org/docs/start", format, readable } });
		const [reply] = await once(worker, "message");
		return reply;
	} finally {
		await worker.terminate();
	}
}

test("keeps sibling examples, fenced indentation, table relationships and relative links", async () => {
	const { result } = await extract(`<html><body><nav>Skip this</nav><main>
		<article><pre><span>run</span>\n  command</pre></article>
		<article><a href="../api">Reference</a><table><tr><th>Flag</th><th>Default</th></tr><tr><td><code>-j</code></td><td>4</td></tr></table></article>
	</main></body></html>`);
	expect(result.extraction).toBe("html-main");
	expect(result.content).not.toContain("Skip this");
	expect(result.content).toContain("```\nrun\n  command\n```");
	expect(result.content).toContain("[Reference](https://example.org/api)");
	expect(result.content).toContain("| Flag | Default |\n| --- | --- |\n| `-j` | 4 |");
});

test("keeps grouped table rows contiguous and respects pre language hints", async () => {
	const { result } = await extract(`<html><body><main>
		<table><thead><tr><th>Flag</th><th>Default</th></tr></thead>
		<tbody><tr><th scope="row">jobs</th><td>4</td></tr></tbody>
		<tfoot><tr><td>Total</td><td>4</td></tr></tfoot></table>
		<pre class="language-ts"><code class="highlight">run()</code></pre>
	</main></body></html>`);
	expect(result.content).toContain("| Flag | Default |\n| --- | --- |\n| jobs | 4 |\n| Total | 4 |");
	expect(result.content).toContain("```ts\nrun()\n```");
});

test("fragment fallback retains siblings in each format without leaking inactive content", async () => {
	const html = "<p>First</p><script>NOISE</script><style>NOISE</style><template>NOISE</template><p>Last</p>";
	for (const format of ["markdown", "text", "html"]) {
		const { result } = await extract(html, format);
		expect(result).toMatchObject({ extraction: "html-body", outputFormat: format });
		expect(result.content).toMatch(/First[\s\S]+Last/);
		expect(result.content).not.toContain("NOISE");
	}
});

test("a script-only shell is not evidence; only explicit raw HTML returns the source", async () => {
	const html = "<html><head><title>Shell</title></head><body><script>NOISE</script></body></html>";
	for (const [format, readable] of [
		["markdown", true],
		["html", true],
		["text", false],
		["markdown", false],
	] as const) {
		expect(await extract(html, format, readable)).toMatchObject({ ok: false, error: { kind: "extraction" } });
	}
	expect(await extract(html, "html", false)).toMatchObject({ ok: true, result: { content: html, extraction: "raw" } });
});
