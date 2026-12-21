import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { compactText } from "./render-text";

/** Keep the status mark ahead of counts so truncation doesn't hide it. */
export function toolStatus(theme: Theme, status: "success" | "warning" | "error", text: string): string {
	const marker = status === "warning" ? "! " : status === "error" ? "× " : "";
	return theme.fg(status, marker + text);
}

export function warningCount(count: number): string {
	return count === 0 ? "" : ` · ${count} warning${count === 1 ? "" : "s"}`;
}

export function webToolRenderers<Args, Details>(
	action: string,
	progress: string,
	renderInput: (args: Args | undefined, theme: Theme) => string,
	renderDetails: (details: Details, theme: Theme) => string,
) {
	return {
		renderCall(args: Args, theme: Theme) {
			return new Text(renderInput(args, theme), 0, 0);
		},
		renderResult(result: AgentToolResult<Details | undefined>, { isPartial }: ToolRenderResultOptions, theme: Theme, context: { isError: boolean }) {
			if (isPartial) return new Text(theme.fg("muted", progress), 0, 0);
			if (context.isError) {
				const message = result.content.find(item => item.type === "text")?.text;
				return new Text(toolStatus(theme, "error", message ? compactText(message, 240) : `${action} failed`), 0, 0);
			}
			const summary = result.details === undefined
				? toolStatus(theme, "warning", `${action} · no output`)
				: renderDetails(result.details, theme);
			return new Text(summary, 0, 0);
		},
	};
}
