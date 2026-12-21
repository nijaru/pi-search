import { expect, it } from "bun:test";
import { createFetchSnapshots } from "./fetch-snapshots";
import { createWebFetchTool, type WebFetchParams } from "./fetch-tool";
import { pageContent } from "./fetch-view";

const url = "https://example.test/docs";
function fixture(text: string, mime = "text/markdown") {
	let reads = 0;
	const snapshots = createFetchSnapshots();
	const tool = createWebFetchTool({
		snapshots, lookup: async () => [{ address: "93.184.216.34", family: 4 }],
		transport: async () => {
			reads++;
			return { status: 200, statusText: "OK", headers: new Headers({ "content-type": mime }),
				body: (async function* () { yield new TextEncoder().encode(text); })() };
		},
	});
	return {
		reads: () => reads, snapshots,
		run: (params: Partial<WebFetchParams>) => tool.execute("fetch", { url, ...params }, undefined, undefined, {} as never),
	};
}

it("jumps to duplicate headings, skips fenced examples and searches the same immutable text", async () => {
	const text = "# Root\n```inline```\n```ts\n## Hidden\n```\n~~~\n# Also hidden\n~~~\n## Examples\nİ🙂\n## Examples\n" + "a".repeat(500) + "Foo<T>() and foo<T>()";
	const { run, reads, snapshots } = fixture(text);
	const first = (await run({ maxLength: 15 })).details!;
	const { snapshotId } = first;
	const offset = text.lastIndexOf("## Examples");
	expect(first.sections).toEqual(["@0 # Root", `@${text.indexOf("## Examples")} ## Examples`, `@${offset} ## Examples`]);
	const found = (await run({ snapshotId, find: "FOO<T>()" })).details!;
	expect(found.content).toBe(`[@${text.indexOf("Foo") - 240} ## Examples]\n${"a".repeat(240)}Foo<T>() and foo<T>()`);
	expect((await run({ snapshotId, offset })).details!.content).toBe(text.slice(offset));
	expect((await run({ snapshotId, find: ".*" })).content[0]).toMatchObject({ text: expect.stringContaining("No matches") });
	snapshots.clear();
	await expect(run({ snapshotId, find: "Foo" })).rejects.toThrow(/WEB_FETCH_SNAPSHOT_UNAVAILABLE/);
	expect(reads()).toBe(1);
});

it("continues literal searches at the first unserved hit, not the rendered length", async () => {
	const text = Array.from({ length: 12 }, (_, i) => `${"🙂".repeat(501)}[hit]+${i}`).join("");
	const { run, reads } = fixture(text, "text/plain");
	let params: Partial<WebFetchParams> = { find: "[hit]+", maxLength: 701 };
	const hits: string[] = [];
	for (let n = 0; n < 15; n++) {
		const result = await run(params);
		const { content, nextOffset } = result.details!;
		expect(Buffer.from(content).toString()).toBe(content);
		hits.push(...content.match(/\[hit\]\+\d+/g) ?? []);
		if (nextOffset === undefined) break;
		expect(nextOffset).toBeGreaterThan(params.offset ?? 0);
		const output = result.content[0];
		if (output.type !== "text") throw new Error("expected passages");
		params = JSON.parse(output.text.match(/^Continue with web_fetch: (.+)$/m)![1]!);
		expect(params.find).toBe("[hit]+");
		expect(params.offset).toBe(nextOffset);
	}
	expect(hits).toEqual(text.match(/\[hit\]\+\d+/g)!);
	expect(reads()).toBe(1);
});

it("bounds dense matches, preserves Unicode and reports incomplete search coverage", async () => {
	const { run } = fixture("🙂".repeat(50_000));
	const result = await run({ find: "🙂", maxLength: 32_000 });
	expect(result.details!.nextOffset).toBe(4000);
	expect(Buffer.byteLength(result.details!.content)).toBeLessThan(32_000);
	const partial = pageContent({ ...result.details!, nextOffset: undefined, truncated: true }, { find: "missing", maxLength: 50, offset: 0 });
	expect(partial.warnings.at(-1)?.code).toBe("partial");
});

it("validates queries before acquisition", async () => {
	const { run, reads } = fixture("unused");
	for (const find of ["", "  ", "x".repeat(257), "longer than budget"]) {
		await expect(run({ find, maxLength: 10 })).rejects.toThrow(/WEB_FETCH_INVALID_REQUEST/);
	}
	expect(reads()).toBe(0);
});
