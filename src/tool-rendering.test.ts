import { beforeAll, describe, expect, it } from "bun:test";
import { initTheme, ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { FetchedContent, Provider, SearchResponse } from "./contracts";
import { createWebFetchTool } from "./fetch-tool";
import { createWebSearchTool } from "./search-tool";

const provider: Provider = {
	id: "brave", capabilities: {}, profile: { auth: "direct", costModel: "unknown" },
	async search() { throw new Error("Renderer must not call a provider"); },
};
const control = "\u001b]52;c;dGVzdA==\u0007";
const searchDetails: SearchResponse = {
	query: "private query", provider: "brave", appliedOptions: [],
	results: [{
		url: "https://example.test/source", title: "Search result title", provider: "brave", searchQuery: "private query",
		excerpt: "Search excerpt", excerptKind: "provider-excerpt",
	}],
	answer: { text: "Provider answer", provider: "brave", contentTrust: "untrusted", citations: [] },
	warnings: [{ code: "partial-results", message: "Search warning detail" }],
};
const fetchDetails: FetchedContent = {
	url: "https://example.test/destination", title: "Fetched title", content: "Fetch excerpt", contentTrust: "untrusted",
	outputFormat: "text", extraction: "plain-text", fetchedAt: "2026-01-01T00:00:00Z", status: 200,
	redirectCount: 1, bytesRead: 50, offset: 0, truncated: true, warnings: [{ code: "truncated", message: "Content was truncated" }],
};
const fixtures = [
	{
		tool: createWebSearchTool(provider), args: { query: `private${control}\nquery`, advanced: { provider: "brave" } },
		details: searchDetails, progress: "Searching…", summary: "! Searched · 1 result · 1 warning · brave",
		goodDetails: { ...searchDetails, warnings: [] }, goodSummary: "Searched · 1 result · brave",
		input: "web_search private query", hidden: ["https://example.test/source", "Search result title", "Search excerpt", "Provider answer", "Search warning detail"],
	},
	{
		tool: createWebFetchTool(), args: { url: `https://example.test/${control}selected` },
		details: fetchDetails, progress: "Fetching…", summary: "! 200 OK · truncated",
		goodDetails: { ...fetchDetails, truncated: false, warnings: [] }, goodSummary: "200 OK",
		input: "web_fetch https://example.test/selected", hidden: ["https://example.test/destination", "Fetched title", "Fetch excerpt", "Preview (untrusted)"],
	},
];

function toolRow(tool: (typeof fixtures)[number]["tool"]): ToolExecutionComponent {
	// Pi pairs each definition with its own args before erasing the schema type.
	return new ToolExecutionComponent(tool.name, "call", undefined, { showImages: false, outputPad: 1 }, tool as ToolRenderers, { requestRender() {} } as TUI, process.cwd());
}

function transcript(row: ToolExecutionComponent, width = 100): string {
	const lines = row.render(width);
	expect(lines.length).toBeGreaterThan(2);
	for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	const raw = lines.join("\n");
	expect(raw).not.toContain(control);
	return stripTerminalSequences(raw);
}

beforeAll(() => initTheme("dark", false));

describe("web tool transcript rows", () => {
	it("shows the selected product, batch size, elapsed time and only reported cost", () => {
		const row = toolRow(createWebSearchTool(provider));
		const details = { ...searchDetails, provider: "parallel", product: "fast", batchSize: 3, latencyMs: 642, warnings: [] };
		row.updateResult({ content: [], isError: false, details });
		expect(transcript(row)).toContain("Searched · 1 result · parallel/fast · 3 queries · 642ms");
		row.updateResult({ content: [], isError: false, details: { ...details, provider: "exa", product: "lite", batchSize: undefined, usage: { costUsd: 0.004 } } });
		expect(transcript(row)).toContain("Searched · 1 result · exa/lite · 642ms · $0.004");
	});

	it("treats pagination as success without hiding unrelated warnings", () => {
		const row = toolRow(createWebFetchTool());
		const page = { ...fetchDetails, nextOffset: 13, latencyMs: 384 };
		row.updateResult({ content: [], details: page, isError: false });
		expect(transcript(row).trim()).toEndWith("200 OK · 384ms");
		expect(transcript(row)).not.toContain("!");
		const warnings = [...page.warnings, { code: "partial", message: "Incomplete HTML" }];
		row.updateResult({ content: [], details: { ...page, warnings }, isError: false });
		expect(transcript(row).trim()).toEndWith("! 200 OK · 384ms · 1 warning");
	});

	for (const { tool, args, input, progress, details, goodDetails, goodSummary, summary, hidden } of fixtures) {
		it(`${tool.name} shows only the input and summary in both views`, () => {
			const row = toolRow(tool);
			row.updateArgs(args);
			row.setArgsComplete();
			row.markExecutionStarted();
			const content = [{ type: "text", text: "Raw tool output" }];
			row.updateResult({ content, isError: false }, true);
			expect(transcript(row)).toContain(progress);
			row.updateResult({ content, details: goodDetails, isError: false });
			expect(transcript(row)).toContain(goodSummary);
			row.updateResult({ content, details, isError: false });
			for (const expanded of [false, true]) {
				row.setExpanded(expanded);
				const text = transcript(row);
				expect(text).toContain(input);
				expect(text).toContain(summary);
				for (const detail of [...hidden, "Raw tool output"]) expect(text).not.toContain(detail);
				transcript(row, 24);
			}
			row.updateResult({ content: [{ type: "text", text: `Failure ${control}detail` }], isError: true });
			expect(transcript(row)).toContain("Failure detail");
		});
	}
});
