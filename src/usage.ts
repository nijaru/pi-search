import type { Usage } from "@earendil-works/pi-ai";
import type { ProviderUsage } from "./contracts";

/** Count known tokens for one call. A reported total can include tokens not in the breakdown. */
export function knownTokenCount(usage: ProviderUsage | undefined): number | undefined {
	if (usage?.totalTokens !== undefined) return usage.totalTokens;
	if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) return undefined;
	return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

/** Map known usage to Pi's numeric slots without estimating provider costs. */
export function toolUsage(usage: ProviderUsage | undefined): Usage | undefined {
	const tokens = knownTokenCount(usage);
	if (usage === undefined || (tokens === undefined && usage.costUsd === undefined)) return undefined;
	return {
		input: usage.inputTokens ?? 0,
		output: usage.outputTokens ?? 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens ?? 0,
		cost: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
			total: usage.costUsd ?? 0,
			...(usage.costUsd === undefined ? {} : { totalFromProvider: true }),
		},
	};
}
