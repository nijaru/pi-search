import type { AgentToolResult, Theme, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { sanitizeBlock } from "./render-text";

type RenderContext<Args> = Pick<Parameters<NonNullable<ToolDefinition["renderCall"]>>[2], "expanded" | "isPartial" | "isError" | "outputPad"> & { args: Args };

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
	renderDetails: (details: Details, expanded: boolean, theme: Theme) => string,
) {
	return {
		// The default Box adds vertical padding. Self rendering leaves only Pi's
		// separator and the content row when collapsed.
		renderShell: "self" as const,
		renderCall(args: Args, theme: Theme, context: RenderContext<Args>) {
			// Pi calls this slot even before there is a partial result.
			if (!context.isPartial) return new Container();
			return context.expanded
				? new Text(renderInput(args, theme), context.outputPad, 0)
				: new TruncatedText(theme.fg("muted", progress));
		},
		renderResult(result: AgentToolResult<Details | undefined>, _options: ToolRenderResultOptions, theme: Theme, context: RenderContext<Args>) {
			const { expanded, isPartial, isError } = context;
			if (isPartial) {
				return expanded ? new Text(theme.fg("warning", progress), context.outputPad, 0) : new Container();
			}
			if (!expanded) {
				const summary = isError ? toolStatus(theme, "error", `${action} failed`)
					: result.details === undefined ? toolStatus(theme, "warning", `${action} · no output`)
					: renderDetails(result.details, false, theme);
				return new TruncatedText(summary);
			}
			const content = result.content.find((item) => item.type === "text");
			const details = result.details === undefined
				? theme.fg(isError ? "error" : "dim", content === undefined ? `No ${action.toLowerCase()} output` : sanitizeBlock(content.text, 4_000))
				: renderDetails(result.details, true, theme);
			// Include the expanded input in this slot so it is also available in
			// HTML export, which calls the header renderer only in collapsed mode.
			return new Text(`${renderInput(context.args, theme)}\n${details}`, context.outputPad, 0);
		},
	};
}
