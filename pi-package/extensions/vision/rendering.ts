import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, Text } from "@earendil-works/pi-tui";
import { truncateTextByWidth } from "../../shared/display-width";
import { renderLabeledWrappedText } from "../../shared/labeled-wrapped-text";
import { normalizeCollapsedToolText } from "../../shared/terminal-display-text";
import { getToolResultText } from "../../shared/tool-presentation/bounded";

const COLLAPSED_LINE_LIMIT = 2;
const EXPAND_KEYBINDING = "app.tools.expand";

export function renderVisionCall(
	args: unknown,
	theme: Theme,
	context: { readonly expanded?: boolean } | undefined = {},
): Component {
	const record = isRecord(args) ? args : {};
	const imagePath =
		typeof record["image_path"] === "string" && record["image_path"].length > 0
			? record["image_path"]
			: "...";
	const prompt =
		typeof record["prompt"] === "string" && record["prompt"].length > 0
			? record["prompt"]
			: "...";
	return new VisionCall({
		imagePath,
		prompt,
		theme,
		expanded: context?.expanded === true,
		badge: buildBackgroundBadge(args),
	});
}

export function renderVisionResult(
	result: AgentToolResult<unknown>,
	options: { readonly expanded?: boolean; readonly isPartial?: boolean },
	theme: Theme,
	context:
		| {
				readonly isError?: boolean;
		  }
		| undefined = {},
): Component {
	return new VisionResult({
		text: Array.isArray(result?.content) ? getToolResultText(result) : "",
		label: context?.isError === true ? "Error" : "Description",
		theme,
		expanded: options?.expanded === true,
	});
}

class VisionCall implements Component {
	public constructor(
		private readonly options: {
			readonly imagePath: string;
			readonly prompt: string;
			readonly theme: Theme;
			readonly expanded: boolean;
			readonly badge: string | undefined;
		},
	) {}

	public render(width: number): string[] {
		const path = renderLabeledWrappedText({
			label: "describe_image:",
			text: this.options.imagePath,
			width,
			labelStyle: (value) =>
				this.options.theme.fg("toolTitle", this.options.theme.bold(value)),
			textStyle: (value) => this.options.theme.fg("toolOutput", value),
		});
		const badgeLines =
			this.options.badge === undefined
				? []
				: new Text(
						this.options.theme.fg("muted", this.options.badge.trim()),
						0,
						0,
					).render(width);
		if (this.options.expanded) {
			return [
				...path,
				...badgeLines,
				"--- Prompt ---",
				...new Text(this.options.prompt, 0, 0).render(width),
			];
		}
		return [
			...path,
			...badgeLines,
			...renderCollapsedText(
				this.options.prompt,
				"Prompt",
				this.options.theme,
				width,
			),
		];
	}

	public invalidate(): void {}
}

class VisionResult implements Component {
	public constructor(
		private readonly options: {
			readonly text: string;
			readonly label: "Description" | "Error";
			readonly theme: Theme;
			readonly expanded: boolean;
		},
	) {}

	public render(width: number): string[] {
		return this.options.expanded
			? [
					`--- ${this.options.label} ---`,
					...new Text(this.options.text, 0, 0).render(width),
				]
			: renderCollapsedText(
					this.options.text,
					this.options.label,
					this.options.theme,
					width,
				);
	}

	public invalidate(): void {}
}

function buildBackgroundBadge(args: unknown): string | undefined {
	if (!isRecord(args)) {
		return undefined;
	}
	const explicitBackground = args["background"] === true;
	const waitSeconds = args["wait_seconds"];
	const hasValidWait =
		typeof waitSeconds === "number" &&
		Number.isFinite(waitSeconds) &&
		waitSeconds >= 0;

	if (explicitBackground || (hasValidWait && waitSeconds === 0)) {
		return " [background]";
	}
	if (hasValidWait) {
		return ` (wait ${waitSeconds}s)`;
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function renderCollapsedText(
	text: string,
	label: string,
	theme: Theme,
	width: number,
): string[] {
	// Keep preview lines plain until truncation so ANSI styles do not affect display-width clipping.
	const lines = renderLabeledWrappedText({
		label: `${label}:`,
		text: normalizeCollapsedToolText(text),
		width,
		labelStyle: (value) => value,
		textStyle: (value) => value,
	});
	if (lines.length <= COLLAPSED_LINE_LIMIT) {
		return lines.map((line) => theme.fg("toolOutput", line));
	}
	const preview = lines.slice(0, COLLAPSED_LINE_LIMIT);
	const lastPreviewLine = preview.at(-1) ?? "";
	preview[COLLAPSED_LINE_LIMIT - 1] = truncateTextByWidth(
		`${lastPreviewLine}...`,
		width,
		"...",
	);
	return [
		...preview.map((line) => theme.fg("toolOutput", line)),
		renderExpandHint(
			lines.length - COLLAPSED_LINE_LIMIT,
			lines.length,
			width,
			theme,
		),
	];
}

function renderExpandHint(
	hiddenLineCount: number,
	totalLineCount: number,
	width: number,
	theme: Theme,
): string {
	const keys = getKeybindings().getKeys(EXPAND_KEYBINDING).join("/");
	const hint = `... (${hiddenLineCount} more lines, ${totalLineCount} total, ${keys} to expand)`;
	return theme.fg("muted", truncateTextByWidth(hint, width, "..."));
}
