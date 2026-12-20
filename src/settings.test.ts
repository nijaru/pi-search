import { expect, test } from "bun:test";
import { parseRoutes } from "./settings";

test("only native is implicit; shorthand and bindings share one ordered list", () => {
	expect(parseRoutes()).toEqual([{ provider: "native" }]);
	const work = { provider: "exa/lite", credential: "EXA_WORK_API_KEY" } as const;
	expect(parseRoutes(["parallel/fast", work, "exa/lite", "native"])).toEqual([
		{ provider: "parallel/fast" }, work, { provider: "exa/lite" }, { provider: "native" },
	]);
});

test("rejects ambiguous products, duplicate effective bindings and misplaced keys", () => {
	for (const invalid of [
		null, [], "native", ["parallel"], ["exa"], ["parallel/lite"], ["native", "native"], [{ provider: "native" }], [{ provider: "exa/lite" }],
		["exa/lite", { provider: "exa/lite", credential: "EXA_API_KEY" }],
		[{ provider: "exa/lite", credential: "PARALLEL_API_KEY" }],
		[{ provider: "native", credential: "EXA_API_KEY" }],
		[{ provider: "exa/lite", credential: "literal" }],
		[{ provider: "brave", key: "BRAVE_API_KEY" }],
	]) expect(() => parseRoutes(invalid)).toThrow(/providers/);
});
