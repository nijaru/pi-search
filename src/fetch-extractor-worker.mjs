import { parentPort } from "node:worker_threads";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { extractXDom } from "./x-dom.mjs";

if (!parentPort) throw new Error("Fetch extractor worker requires a parent port");

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

parentPort.on("message", (message) => {
	try {
		parentPort.postMessage({ ok: true, result: extractContent(message.sourceText, message.request) });
	} catch (error) {
		parentPort.postMessage({
			ok: false,
			error: {
				kind: error?.kind === "extraction" ? "extraction" : "unknown",
				message: error?.kind === "extraction" ? error.message : "Local content extraction failed",
			},
		});
	}
});

function extractContent(sourceText, request) {
	const { document } = parseHTML(sourceText);
	const documentTitle = document.querySelector("title")?.textContent?.trim() || undefined;
	if (!request.readable && request.format === "html") {
		return { content: sourceText, outputFormat: "html", extraction: "raw", title: documentTitle };
	}

	const sourceUrl = new URL(request.url);
	if (request.readable && ["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(sourceUrl.hostname) && /\/(?:status|article)\//.test(sourceUrl.pathname)) {
		const selected = extractXDom(document, { url: request.url, postId: sourceUrl.pathname.match(/\/status\/(\d+)/)?.[1] });
		if (!selected) throw extractionError("X returned no readable post or Article body; login pages and previews are not evidence");
		if (selected.collapsedPostIds?.length) throw extractionError("X returned collapsed post previews, not full text");
		const extraction = /\/article\//.test(sourceUrl.pathname) ? "x-article" : "x-post";
		if (request.format === "html") return { content: selected.html, outputFormat: "html", extraction, title: selected.title };
		if (request.format === "text") {
			const { document: selectedDocument } = parseHTML(`<html><body>${selected.html}</body></html>`);
			return { content: selectedDocument.documentElement.textContent.trim(), outputFormat: "text", extraction, title: selected.title };
		}
		return { content: turndown.turndown(selected.html), outputFormat: "markdown", extraction, title: selected.title };
	}

	for (const node of document.querySelectorAll("head, title, script, style, template, noscript, iframe, [hidden], [aria-hidden=true]")) node.remove();
	if (request.readable) {
		for (const node of document.querySelectorAll("nav, [role=navigation], body > footer")) node.remove();
	}
	// Linkedom leaves fragment siblings at document level. Don't let
	// Readability synthesize a body inside the first sibling and lose the rest.
	const body = document.querySelector("body");
	if (!body) {
		const fragment = document.createElement("div");
		for (const child of Array.from(document.childNodes)) {
			if (child.nodeType === 1 || child.nodeType === 3) fragment.appendChild(child);
		}
		return render(fragment, request, documentTitle, "html-body");
	}

	// Preserve sibling entries, examples and short reference lists that article
	// scoring can discard. Readability mutates its input, so score a copy.
	const main = request.readable && body.querySelector("main, [role=main]");
	if (main && main.textContent.trim()) return render(main, request, documentTitle, "html-main");
	if (request.readable) {
		try {
			const article = new Readability(document.cloneNode(true), { keepClasses: true }).parse();
			if (article?.content && article.textContent?.trim()) {
				const selected = parseHTML(`<html><body>${article.content}</body></html>`).document.body;
				return render(selected, request, article.title?.trim() || documentTitle, "readability");
			}
		} catch {
			// Fall through to the cleaned original, never the source HTML.
		}
	}
	return render(body, request, documentTitle, "html-body");
}

function render(root, request, title, extraction) {
	if (!root.textContent.trim() && !root.querySelector("img")) throw extractionError("HTML contains no readable body");
	const outputFormat = request.format === "html" || request.format === "text" ? request.format : "markdown";
	let content;
	if (outputFormat === "html") {
		content = root.innerHTML;
	} else if (outputFormat === "text") {
		for (const node of root.querySelectorAll("br, p, div, li, pre, tr, h1, h2, h3, h4, h5, h6")) node.after("\n");
		for (const cell of root.querySelectorAll("th, td")) cell.after("\t");
		content = root.textContent.trim();
	} else {
		for (const link of root.querySelectorAll("a[href], img[src]")) {
			const attr = link.localName === "a" ? "href" : "src";
			const target = URL.parse(link.getAttribute(attr), request.url);
			if (target && ["http:", "https:"].includes(target.protocol)) link.setAttribute(attr, target.href);
		}
		content = markdown.turndown(root.innerHTML);
	}
	if (!content.trim()) throw extractionError("HTML contains no readable body");
	return { content, outputFormat, extraction, title };
}

// Keep the original X converter independent of ordinary HTML rules.
const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
markdown.addRule("pre", {
	filter: "pre",
	replacement(_, node) {
		const classes = `${node.querySelector("code")?.className ?? ""} ${node.className}`;
		const language = classes.match(/\blanguage-([\w+#.-]+)/)?.[1] ?? "";
		const code = node.textContent.replace(/\n$/, "");
		let fence = "```";
		for (const [run] of code.matchAll(/`{3,}/g)) if (run.length >= fence.length) fence = run + "`";
		return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
	},
});
markdown.addRule("cell", {
	filter: ["th", "td"],
	replacement(content) {
		return " | " + content.trim().replaceAll("|", "\\|").replace(/\n+/g, " ");
	},
});
markdown.addRule("rowGroup", {
	filter: ["thead", "tbody", "tfoot"],
	replacement: content => content,
});
markdown.addRule("row", {
	filter: "tr",
	replacement(content, node) {
		const header = !node.previousElementSibling && (node.parentNode.localName === "thead" ||
			(node.closest("table")?.querySelector("tr") === node && node.querySelector("th:not([scope=row])")));
		return content.trim() + " |\n" + (header ? "|" + " --- |".repeat(node.children.length) + "\n" : "");
	},
});

function extractionError(message) {
	const error = new Error(message);
	error.kind = "extraction";
	return error;
}
