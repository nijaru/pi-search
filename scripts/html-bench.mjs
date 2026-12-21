// node scripts/html-bench.mjs [--show] — original, offline coding-page miniatures.
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { Defuddle } from "defuddle/node";
import { htmlToMarkdown } from "webforai";

globalThis.fetch = () => {
	throw Error("Offline benchmark");
};
const url = "https://docs.example.org/sdk/setup";
// Required evidence, then Markdown structure. Noise markers are scored separately.
const cases = [
	[
		"guide",
		'<main><h1>Setup</h1><p>Install the client with <code>bun add jet</code>.</p><a href="../api">API</a></main>',
		["Setup", "bun add jet", "API"],
		[/^# Setup$/m, "`bun add jet`", "[API](https://docs.example.org/api)"],
	],
	[
		"syntax",
		'<main><h2>Read</h2><pre><code class="language-ts"><span>if</span> (ok) {\n  read();\n}</code></pre></main>',
		["if (ok) {\n  read();\n}"],
		["```ts", "## Read"],
	],
	["terminal", "<main><pre>$ jet build\n  done in 2ms</pre></main>", ["$ jet build\n  done in 2ms"], ["```"]],
	[
		"flags",
		"<main><table><tr><th>Flag</th><th>Default</th></tr><tr><td><code>--jobs</code></td><td>4</td></tr></table></main>",
		["Flag", "Default", "--jobs", "4"],
		[/\|\s*Flag\s*\|\s*Default\s*\|/, /\|\s*:?-+\s*\|/, "`--jobs`"],
	],
	[
		"faq",
		"<main><details><summary>Reset?</summary><p>Remove <code>.cache</code> first.</p></details></main>",
		["Reset?", "Remove", ".cache"],
		["`.cache`"],
	],
	[
		"releases",
		"<main><article><h2>v3</h2><p>Added sync.</p></article><article><h2>v2</h2><p>Fixed locks.</p></article></main>",
		["Added sync", "Fixed locks"],
		["## v3", "## v2"],
	],
	[
		"index",
		'<main><ul><li><a href="/get">Get</a></li><li><a href="/put">Put</a></li></ul></main>',
		["Get", "Put"],
		["[Get](https://docs.example.org/get)", "[Put](https://docs.example.org/put)"],
	],
	[
		"issue",
		'<main><h1>Crash</h1><div class="comment"><p>Run twice.</p></div><div class="comment"><p>Fixed in <code>abc123</code>.</p></div></main>',
		["Crash", "Run twice", "abc123"],
		["`abc123`"],
	],
	[
		"reference",
		"<main><dl><dt><code>flush()</code></dt><dd>Wait for writes.</dd><dt><code>end()</code></dt><dd>Close socket.</dd></dl></main>",
		["flush()", "Wait for writes", "end()", "Close socket"],
		["`flush()`", "`end()`"],
	],
	[
		"blog",
		`<article><h1>Locking</h1><p>${"Acquire locks in a consistent order to avoid deadlocks. ".repeat(11)}</p><p>Use <strong>timeouts</strong>.</p></article>`,
		["Acquire locks", "timeouts"],
		["**timeouts**"],
	],
	[
		"legacy",
		"<div><h2>Compiler</h2><p>Target <code>wasm32</code>.</p><div hidden>NOISEhidden</div></div>",
		["Compiler", "wasm32"],
		["## Compiler", "`wasm32`"],
	],
	[
		"fragment",
		"<h2>Upgrade</h2><p>Run <code>migrate</code> before restart.</p>",
		["Upgrade", "migrate", "before restart"],
		["`migrate`"],
	],
	[
		"nested fence",
		'<main><pre><code class="language-md">```js\nalert(1)\n```</code></pre></main>',
		["```js\nalert(1)\n```"],
		[/````md|~~~md/],
	],
	[
		"trace",
		"<main><pre><span>Error: stale</span>\n    at run (a.js:2)</pre><p>Restart daemon.</p></main>",
		["Error: stale\n    at run (a.js:2)", "Restart daemon"],
		["```"],
	],
];
const worker = new Worker(new URL("../src/fetch-extractor-worker.mjs", import.meta.url));
const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
const doc = (html) => parseHTML(html).document;
const methods = {
	baseline(html) {
		let article;
		try {
			article = new Readability(doc(html)).parse();
		} catch {
			return html;
		}
		return article ? td.turndown(article.content) : html;
	},
	improved: async (sourceText) => {
		worker.postMessage({ sourceText, mimeType: "text/html", request: { url, readable: true, format: "markdown" } });
		const [reply] = await once(worker, "message");
		if (!reply.ok) throw Error(reply.error.message);
		return reply.result.content;
	},
	defuddle: async (html) => (await Defuddle(doc(html), url, { markdown: true, useAsync: false })).content,
	webforai: (html) => htmlToMarkdown(html, { url }),
};
try {
	for (const [name, convert] of Object.entries(methods)) {
		let evidence = 0,
			structure = 0,
			total = 0,
			checks = 0,
			noisy = 0,
			errors = 0;
		const misses = [];
		for (const [id, body, facts, syntax] of cases) {
			const html = `<html><head><title>SDK manual</title><style>NOISEcss</style></head><body><nav>NOISEnav</nav>${body}<footer>NOISEfooter</footer><script>NOISEjs</script></body></html>`;
			let output = "";
			try {
				output = (await convert(html)) || "";
			} catch (e) {
				errors++;
				console.error(name, id, e.message);
			}
			const has = (x) => (typeof x === "string" ? output.includes(x) : x.test(output));
			evidence += facts.filter(has).length;
			total += facts.length;
			structure += syntax.filter(has).length;
			checks += syntax.length;
			if (output.includes("NOISE")) noisy++;
			if (![...facts, ...syntax].every(has)) misses.push(id);
			if (process.argv.includes("--show")) console.log(name, id, JSON.stringify(output));
		}
		console.log(
			`${name}: evidence ${evidence}/${total}, structure ${structure}/${checks}, noisy pages ${noisy}, errors ${errors}, missed checks: ${misses.join(", ") || "none"}`,
		);
	}
} finally {
	await worker.terminate();
}
