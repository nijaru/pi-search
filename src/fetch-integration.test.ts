import { expect, test } from "bun:test";
import type { Provider } from "./contracts";
import type { DirectTransport } from "./direct-transport";
import { createFetchSnapshots } from "./fetch-snapshots";
import { createWebFetchTool } from "./fetch-tool";
import { createWebSearchTool } from "./search-tool";

const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
const sourceText = (url: string) => `Source ${url}: ${"evidence ".repeat(150)}`;
const transport: DirectTransport = async target => ({ status: 200, statusText: "OK", headers: new Headers({ "content-type": "text/plain" }), body: { async *[Symbol.asyncIterator]() { yield new TextEncoder().encode(sourceText(target.url.href)); } } });
function provider(count: number): Provider {
	return { id: "exa", profile: { auth: "none", costModel: "unknown" }, capabilities: {}, search: async request => ({ query: request.query, provider: "exa", results: Array.from({ length: count }, (_, i) => ({ url: `https://example.test/${i}`, provider: "exa", searchQuery: request.query })), warnings: [], appliedOptions: [] }) };
}

test("search returns sources; fetch reads only the selected page and follows its rendered continuation", async () => {
	const snapshots = createFetchSnapshots();
	const search = createWebSearchTool(provider(9));
	const result = await search.execute("search", { query: "q" }, undefined, undefined, {} as never);
	expect(result.details!.results).toHaveLength(8);
	expect(result.details!.sourceContents).toBeUndefined();
	let reads = 0;
	const fetch = createWebFetchTool({ snapshots, lookup, transport: async (...args) => { reads++; return transport(...args); } });
	const url = result.details!.results[2]!.url;
	const first = await fetch.execute("fetch", { url, maxLength: 100 }, undefined, undefined, {} as never);
	const output = first.content[0];
	if (output.type !== "text") throw new Error("Expected text");
	const next = JSON.parse(output.text.match(/^Continue with web_fetch: (.+)$/m)![1]!);
	expect(next).toMatchObject({ url, snapshotId: first.details!.snapshotId, offset: 100 });
	const second = await fetch.execute("page", { ...next, maxLength: 100 }, undefined, undefined, {} as never);
	expect(second.details!.content).toBe(sourceText(url).slice(100, 200));
	expect(reads).toBe(1);
	snapshots.close();
	await expect(fetch.execute("closed", next, undefined, undefined, {} as never)).rejects.toMatchObject({ code: "WEB_FETCH_SNAPSHOT_UNAVAILABLE" });
});
