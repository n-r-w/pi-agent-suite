import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Identifies TUI sessions that can use package background execution and live callbacks. */
export function isInteractiveTuiSession(
	ctx: Pick<ExtensionContext, "mode" | "hasUI">,
): boolean {
	return ctx.mode === "tui" && ctx.hasUI === true;
}
