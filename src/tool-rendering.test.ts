import { beforeAll, describe, expect, it } from "bun:test";
import { initTheme, ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { FetchedContent, Provider, ResearchResponse, SearchResponse } from "./contracts";
import { createWebFetchTool } from "./fetch-tool";
import { createWebResearchTool } from "./research-tool";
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
	redirectCount: 1, bytesRead: 50, offset: 0, truncated: true, warnings: [],
};
const researchDetails: ResearchResponse = {
	question: "private question", provider: "brave", results: searchDetails.results, fetched: [fetchDetails],
	stepsCompleted: 3, providerCalls: 2, fetchesCompleted: 1, fetchAttempts: 1, stopReason: "partial",
	warnings: [{ code: "partial-results", message: "Research warning detail" }],
};
const fixtures = [
	{
		tool: createWebSearchTool(provider), args: { query: `private${control}\nquery`, advanced: { provider: "brave" } },
		details: searchDetails, progress: "Searching…", summary: "! Searched · 1 result · 1 warning", error: "× Search failed",
		goodDetails: { ...searchDetails, warnings: [] }, goodSummary: "Searched · 1 result",
		input: 'web_search "private query"', expanded: ["brave", "https://example.test/source", "Search result title", "Search excerpt", "Provider answer", "Search warning detail"],
	},
	{
		tool: createWebFetchTool(), args: { url: `https://example.test/${control}selected` },
		details: fetchDetails, progress: "Fetching…", summary: "! Fetched · 13 chars · truncated", error: "× Fetch failed",
		goodDetails: { ...fetchDetails, truncated: false }, goodSummary: "Fetched · 13 chars",
		input: "web_fetch https://example.test/selected", expanded: ["https://example.test/destination", "Fetched title", "Fetch excerpt", "Preview (untrusted)"],
	},
	{
		tool: createWebResearchTool(() => provider),
		args: { question: `private${control}\nquestion`, queries: [`first${control}\nquery`, "second query"], budget: {} },
		details: researchDetails, progress: "Researching…", summary: "! Research partial · 2 searches · 1 result · 1 fetched · 1 warning", error: "× Research failed",
		goodDetails: { ...researchDetails, stopReason: "completed", warnings: [] }, goodSummary: "Research completed · 2 searches · 1 result · 1 fetched",
		input: 'web_research "private question"', expanded: ["first query", "second query", "brave", "https://example.test/source", "Fetched title", "Research warning detail"],
	},
];

function toolRow(tool: (typeof fixtures)[number]["tool"]): ToolExecutionComponent {
	// Pi pairs each definition with its own args before erasing the schema type.
	return new ToolExecutionComponent(tool.name, "call", undefined, { showImages: false, outputPad: 1 }, tool as ToolRenderers, { requestRender() {} } as TUI, process.cwd());
}

function collapsedLine(row: ToolExecutionComponent, width: number): string {
	const lines = row.render(width);
	// Pi owns the separating spacer. The tool must contribute exactly one row.
	expect(lines).toHaveLength(2);
	expect(lines[0]).toBe("");
	expect(visibleWidth(lines[1]!)).toBeLessThanOrEqual(width);
	return stripTerminalSequences(lines[1]!).trim();
}

function expandedText(row: ToolExecutionComponent, width = 100): string {
	const lines = row.render(width);
	expect(lines.length).toBeGreaterThan(2);
	for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	const raw = lines.join("\n");
	expect(raw).not.toContain(control);
	return stripTerminalSequences(raw);
}

beforeAll(() => initTheme("dark", false));

describe("web tool transcript rows", () => {
	for (const fixture of fixtures) {
		const { tool, args, details, goodDetails, goodSummary, progress, summary, error, input, expanded } = fixture;
		it(`${tool.name} stays on one row while pending, streaming, and settled`, () => {
			const row = toolRow(tool);
			expect(collapsedLine(row, 24)).toBe(progress);
			// Expansion can occur before arguments finish streaming.
			row.setExpanded(true);
			expect(stripTerminalSequences(row.render(100).join("\n"))).toContain(tool.name);
			row.setExpanded(false);
			row.updateArgs(args);
			row.setArgsComplete();
			row.markExecutionStarted();
			const content = [{ type: "text", text: "Raw tool output\nhttps://example.test/raw" }];
			row.updateResult({ content, isError: false }, true);
			for (const width of [1, 12, 24, 80]) collapsedLine(row, width);
			expect(collapsedLine(row, 24)).toBe(progress);

			row.updateResult({ content, details: goodDetails, isError: false });
			expect(collapsedLine(row, 80)).toBe(goodSummary);
			row.updateResult({ content, details, isError: false });
			expect(collapsedLine(row, 80)).toBe(summary);
			for (const width of [12, 24]) expect(collapsedLine(row, width)).toStartWith("! ");
			collapsedLine(row, 1);

			row.setExpanded(true);
			const text = expandedText(row);
			expect(text).toContain(input);
			for (const detail of expanded) expect(text).toContain(detail);
			expandedText(row, 24);
			row.setExpanded(false);
			expect(collapsedLine(row, 80)).toBe(summary);
		});

		it(`${tool.name} hides error details until expanded`, () => {
			const row = toolRow(tool);
			row.updateArgs(args);
			row.updateResult({ content: [{ type: "text", text: `Failure ${control}detail\nhttps://example.test/private-error` }], isError: true });
			expect(collapsedLine(row, 24)).toBe(error);
			expect(collapsedLine(row, 12)).toStartWith("× ");
			row.setExpanded(true);
			const text = expandedText(row);
			expect(text).toContain(input);
			expect(text).toContain("Failure detail");
			expect(text).toContain("https://example.test/private-error");
		});
	}

	it("shows a fetch warning without exposing the extraction method or warning text", () => {
		const row = toolRow(fixtures[1]!.tool);
		const details: FetchedContent = { ...fetchDetails, truncated: false, warnings: [{ code: "raw-fallback", message: "Fell back to raw HTML" }] };
		row.updateResult({ content: [], details, isError: false });
		expect(collapsedLine(row, 80)).toBe("! Fetched · 13 chars · 1 warning");
	});

	it("shows a failed research batch even when Pi has a structured result", () => {
		const row = toolRow(fixtures[2]!.tool);
		row.updateResult({ content: [], details: { ...researchDetails, stopReason: "provider-error" }, isError: false });
		expect(collapsedLine(row, 80)).toBe("× Research failed · 2 searches · 1 result · 1 fetched · 1 warning");
	});
});
