/** Width-aware rendering for the convene_council tool. */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	getMarkdownTheme,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	getKeybindings,
	Markdown,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	sliceTextByWidth,
	truncateTextByWidth,
} from "../../shared/display-width";
import { renderLabeledWrappedText } from "../../shared/labeled-wrapped-text.ts";
import { normalizeCollapsedToolText } from "../../shared/terminal-display-text.ts";
import {
	type CouncilContextUsage,
	type CouncilProgressEvent,
	type CouncilRunDetails,
	formatCouncilElapsedMs,
	isCouncilRunDetails,
} from "./progress";

const EXPAND_TOOL_RESULT_KEYBINDING = "app.tools.expand";
const PARTICIPANT_TITLE_PATTERN = /^(A|B)(?:\s+(.*))?$/;
const COUNCIL_CALL_QUESTION_PREVIEW_LINES = 3;
const COLLAPSED_COUNCIL_PREVIEW_LINES = 5;
const COLLAPSED_COUNCIL_DETAILS_ANSWER_LINES = 3;
const EXPANDED_EVENT_PREVIEW_WIDTH = 240;
const TOKEN_THOUSAND = 1000;
const TOKEN_FRACTION_DIGITS = 1;
const CONTEXT_WARNING_USED_PERCENT = 50;
const CONTEXT_ERROR_USED_PERCENT = 80;
const PERCENT_FACTOR = 100;

/** Stores progress metadata that belongs in the tool-call header. */
interface CouncilRenderState {
	headerDetails?: CouncilRunDetails;
	headerFingerprint?: string;
}

/** Describes the subset of Pi renderer context used by council rendering. */
interface CouncilRenderContext {
	readonly args?: { readonly question?: string };
	readonly state?: CouncilRenderState;
	readonly invalidate?: () => void;
	readonly isError?: boolean;
	readonly expanded?: boolean;
}

/** One renderable piece of a fixed-width line before color is applied. */
interface FixedLinePart {
	readonly text: string;
	readonly color?: ThemeColor;
	readonly bold?: boolean;
	readonly truncate?: boolean;
}

/** Renders the tool-call question with bounded collapsed height and full expanded content. */
class CouncilQuestionHeader implements Component {
	public constructor(
		private readonly question: string,
		private readonly theme: Theme,
		private readonly expanded: boolean,
	) {}

	/** Returns wrapped question rows while preserving the collapsed call preview budget. */
	public render(width: number): string[] {
		return renderWrappedCouncilQuestion({
			label: "convene_council:",
			question: this.question,
			width,
			expanded: this.expanded,
			previewLineBudget: COUNCIL_CALL_QUESTION_PREVIEW_LINES,
			labelStyle: (value) => this.theme.fg("toolTitle", this.theme.bold(value)),
			textStyle: (value) => this.theme.fg("dim", value),
			theme: this.theme,
		});
	}

	/** Keeps the component compatible with the TUI invalidation contract. */
	public invalidate(): void {}
}

/** Renders the persisted progress question with the same collapsed and expanded contract as the main call header. */
class CouncilProgressQuestion implements Component {
	public constructor(
		private readonly question: string,
		private readonly theme: Theme,
		private readonly expanded: boolean,
	) {}

	/** Returns wrapped question rows while preserving the collapsed call preview budget. */
	public render(width: number): string[] {
		return renderWrappedCouncilQuestion({
			label: "  Question:",
			question: this.question,
			width,
			expanded: this.expanded,
			previewLineBudget: COUNCIL_CALL_QUESTION_PREVIEW_LINES,
			labelStyle: (value) => this.theme.fg("muted", value),
			textStyle: (value) => this.theme.fg("dim", value),
			theme: this.theme,
		});
	}

	/** Keeps the component compatible with the TUI invalidation contract. */
	public invalidate(): void {}
}

/** Applies the shared wrapped-question collapsed and expanded rendering contract. */
function renderWrappedCouncilQuestion(options: {
	readonly label: string;
	readonly question: string;
	readonly width: number;
	readonly expanded: boolean;
	readonly previewLineBudget: number;
	readonly labelStyle: (value: string) => string;
	readonly textStyle: (value: string) => string;
	readonly theme: Theme;
}): string[] {
	const wrappedLines = renderLabeledWrappedText({
		label: options.label,
		text: options.question,
		width: options.width,
		labelStyle: options.labelStyle,
		textStyle: options.textStyle,
	});
	if (options.expanded) {
		return wrappedLines;
	}

	const previewLines = wrappedLines.slice(0, options.previewLineBudget);
	const hiddenLineCount = wrappedLines.length - previewLines.length;
	if (hiddenLineCount <= 0) {
		return previewLines;
	}

	previewLines.push(
		renderHiddenLineHint({
			hiddenLineCount,
			totalLineCount: wrappedLines.length,
			width: options.width,
			theme: options.theme,
		}),
	);
	return previewLines;
}

/** Renders the visible header for a convene_council tool call. */
export function renderConveneCouncilCall(
	args: unknown,
	theme: Theme,
	context: CouncilRenderContext | undefined = {},
): Component {
	const expanded = context?.expanded === true;
	const question = extractCouncilQuestion(args);
	const displayedQuestion = expanded
		? question
		: normalizeCollapsedToolText(question);
	const details = context?.state?.headerDetails;
	const badge = buildBackgroundBadge(args);
	if (details === undefined) {
		const header = new CouncilQuestionHeader(
			displayedQuestion,
			theme,
			expanded,
		);
		if (badge === undefined) {
			return header;
		}
		const container = new Container();
		container.addChild(header);
		container.addChild(new Text(theme.fg("muted", badge), 0, 0));
		return container;
	}

	const container = new Container();
	container.addChild(new FixedLines([formatCouncilHeaderLine(details)], theme));
	container.addChild(
		new CouncilProgressQuestion(displayedQuestion, theme, expanded),
	);
	container.addChild(
		new FixedLines([formatParticipantRuntimeLine(details)], theme),
	);
	if (badge !== undefined) {
		container.addChild(new Text(theme.fg("muted", badge), 0, 0));
	}
	return container;
}

/** Renders council output as live progress when details are partial and final answer otherwise. */
export function renderConveneCouncilResult(
	result: AgentToolResult<unknown>,
	options: { readonly expanded?: boolean; readonly isPartial?: boolean },
	theme: Theme,
	context: CouncilRenderContext | undefined = {},
): Component {
	const details = isCouncilRunDetails(result?.details)
		? result.details
		: undefined;
	if (details !== undefined) {
		updateCouncilHeaderDetails(details, context);
		const answer = getResultText(result);
		return options.expanded === true
			? renderExpandedCouncilProgress(details, answer, theme)
			: renderCollapsedCouncilProgress(details, answer, theme, context);
	}

	const answer = getResultText(result) || "(no answer)";
	const label = context.isError === true ? "Error" : "Council";
	if (options.expanded !== true) {
		return new CollapsedCouncilAnswer({
			answer,
			label,
			theme,
			isError: context.isError === true,
		});
	}

	const container = new Container();
	container.addChild(
		new Text(
			theme.fg(
				context.isError === true ? "error" : "accent",
				theme.bold(label),
			),
			0,
			0,
		),
	);
	container.addChild(new Markdown(answer, 0, 0, getMarkdownTheme()));
	return container;
}

function extractCouncilQuestion(args: unknown): string {
	if (!isRecord(args)) {
		return "...";
	}
	const question = args["question"];
	return typeof question === "string" && question.length > 0 ? question : "...";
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

/** Stores the latest progress details for the next call-header render. */
function updateCouncilHeaderDetails(
	details: CouncilRunDetails,
	context: CouncilRenderContext,
): void {
	if (context.state === undefined) {
		return;
	}

	const headerFingerprint = formatCouncilHeaderFingerprint(details);
	if (context.state.headerFingerprint === headerFingerprint) {
		return;
	}

	context.state.headerDetails = details;
	context.state.headerFingerprint = headerFingerprint;
	if (context.invalidate !== undefined) {
		queueMicrotask(context.invalidate);
	}
}

/** Formats a stable value used to avoid redundant renderer invalidations. */
function formatCouncilHeaderFingerprint(details: CouncilRunDetails): string {
	return [
		details.status,
		details.phase,
		String(details.iteration),
		String(details.iterationLimit),
		String(details.elapsedMs),
		...details.participants.map((participant) => participant.display),
	].join("\u001F");
}

/** Formats the first tool-call row around the current council phase. */
function formatCouncilHeaderLine(details: CouncilRunDetails): FixedLinePart[] {
	return [
		{ text: "convene_council", color: "toolTitle", bold: true },
		{ text: " · " },
		{ text: details.phase, color: formatCouncilStatusColor(details.status) },
		{ text: " · " },
		{
			text: `iter ${details.iteration}/${details.iterationLimit}`,
			color: "muted",
		},
		{ text: " · " },
		{ text: formatCouncilElapsedMs(details.elapsedMs), color: "dim" },
	];
}

/** Selects a header phase color from the current council status. */
function formatCouncilStatusColor(
	status: CouncilRunDetails["status"],
): ThemeColor {
	if (status === "succeeded") {
		return "success";
	}
	if (status === "failed" || status === "aborted") {
		return "error";
	}
	return "accent";
}

/** Formats the participant runtime mapping as one compact header row. */
function formatParticipantRuntimeLine(
	details: CouncilRunDetails,
): FixedLinePart[] {
	const [first, second] = details.participants;
	if (
		first !== undefined &&
		second !== undefined &&
		first.display === second.display
	) {
		return [
			{ text: "  " },
			{ text: first.displayName },
			{ text: "/" },
			{ text: second.displayName },
			{ text: " " },
			{ text: first.display, color: "dim", truncate: true },
		];
	}

	const parts: FixedLinePart[] = [];
	for (const [index, participant] of details.participants.entries()) {
		if (index > 0) {
			parts.push({ text: " · ", color: "muted" });
		}
		parts.push(
			{ text: "  " },
			{ text: participant.displayName },
			{ text: " " },
			{ text: participant.display, color: "dim", truncate: true },
		);
	}
	return parts;
}

/** Renders the default compact view for live council progress. */
function renderCollapsedCouncilProgress(
	details: CouncilRunDetails,
	answer: string | undefined,
	theme: Theme,
	context: CouncilRenderContext,
): Component {
	const displayNameWidth = getParticipantDisplayNameWidth(details);
	const participantLines = details.participants.map((participant) =>
		formatCouncilParticipantLine(participant, displayNameWidth),
	);
	const answerPreview = createCollapsedCouncilAnswerPreview(
		details,
		answer,
		theme,
		context,
	);
	return new CollapsedCouncilProgress(participantLines, answerPreview, theme);
}

/** Renders the expanded live progress view with question, participants, and all visible events. */
function renderExpandedCouncilProgress(
	details: CouncilRunDetails,
	answer: string | undefined,
	theme: Theme,
): Component {
	const container = new Container();
	container.addChild(new Text(theme.fg("muted", "─── Question ───"), 0, 0));
	container.addChild(new Text(theme.fg("dim", details.question), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", "─── Participants ───"), 0, 0));
	const displayNameWidth = getParticipantDisplayNameWidth(details);
	for (const participant of details.participants) {
		container.addChild(
			new Text(
				renderFixedLine(
					formatCouncilParticipantLine(participant, displayNameWidth),
					Number.MAX_SAFE_INTEGER,
					theme,
				),
				0,
				0,
			),
		);
	}
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", "─── Progress ───"), 0, 0));
	if (details.omittedEventCount > 0) {
		container.addChild(
			new Text(
				theme.fg(
					"muted",
					`... ${details.omittedEventCount} earlier events omitted`,
				),
				0,
				0,
			),
		);
	}
	if (details.events.length === 0) {
		container.addChild(new Text(theme.fg("muted", "(starting...)"), 0, 0));
	} else {
		for (const event of details.events) {
			container.addChild(
				new Text(
					renderFixedLine(
						formatCouncilEventLineParts(event, EXPANDED_EVENT_PREVIEW_WIDTH),
						Number.MAX_SAFE_INTEGER,
						theme,
					),
					0,
					0,
				),
			);
		}
	}
	if (answer !== undefined) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "─── Result ───"), 0, 0));
		container.addChild(new Markdown(answer, 0, 0, getMarkdownTheme()));
	}
	return container;
}

/** Computes the current name column width from visible terminal width. */
function getParticipantDisplayNameWidth(details: CouncilRunDetails): number {
	return details.participants.reduce(
		(width, participant) =>
			Math.max(width, visibleWidth(participant.displayName)),
		0,
	);
}

/** Pads a text value with spaces until it reaches the requested visible width. */
function padTextToVisibleWidth(text: string, width: number): string {
	const paddingWidth = Math.max(0, width - visibleWidth(text));
	return `${text}${" ".repeat(paddingWidth)}`;
}

/** Formats one stable participant status row. */
function formatCouncilParticipantLine(
	participant: CouncilRunDetails["participants"][number],
	displayNameWidth: number,
): FixedLinePart[] {
	const parts: FixedLinePart[] = [
		{
			text: formatCouncilParticipantStatusIcon(participant.status),
			color: formatCouncilParticipantStatusColor(participant.status),
		},
		{ text: " " },
		{ text: padTextToVisibleWidth(participant.displayName, displayNameWidth) },
		{ text: " " },
		{ text: formatCouncilElapsedMs(participant.elapsedMs), color: "dim" },
	];
	const contextUsage = formatCouncilContextUsage(participant.contextUsage);
	const projectedContextUsage =
		contextUsage !== undefined &&
		participant.contextProjectionStatus !== undefined
			? `${participant.contextProjectionStatus}/${contextUsage}`
			: contextUsage;
	if (projectedContextUsage !== undefined) {
		const color = formatCouncilContextUsageColor(participant.contextUsage);
		parts.push(
			{ text: " · " },
			color === undefined
				? { text: projectedContextUsage }
				: { text: projectedContextUsage, color },
		);
	}
	if (participant.activity !== undefined) {
		parts.push({ text: " · " }, { text: participant.activity, truncate: true });
	}
	return parts;
}

/** Creates the wrapped answer preview shown below persisted participant rows. */
function createCollapsedCouncilAnswerPreview(
	details: CouncilRunDetails,
	answer: string | undefined,
	theme: Theme,
	context: CouncilRenderContext,
): CollapsedCouncilAnswer | undefined {
	if (
		answer === undefined ||
		answer.length === 0 ||
		details.status === "running"
	) {
		return undefined;
	}
	const isError =
		context.isError === true ||
		details.status === "failed" ||
		details.status === "aborted";
	return new CollapsedCouncilAnswer({
		answer,
		label: isError ? "Error" : "Council",
		theme,
		isError,
		previewLineBudget: COLLAPSED_COUNCIL_DETAILS_ANSWER_LINES,
	});
}

/** Selects the participant status icon used by council rows. */
function formatCouncilParticipantStatusIcon(
	status: CouncilRunDetails["participants"][number]["status"],
): string {
	if (status === "running") {
		return "⏳";
	}
	if (status === "succeeded") {
		return "✓";
	}
	if (status === "aborted") {
		return "■";
	}
	return "✗";
}

/** Selects the same status icon colors used by subagent rows. */
function formatCouncilParticipantStatusColor(
	status: CouncilRunDetails["participants"][number]["status"],
): ThemeColor {
	if (status === "running") {
		return "accent";
	}
	if (status === "succeeded") {
		return "success";
	}
	return "error";
}

/** Formats participant context usage like subagent rows. */
function formatCouncilContextUsage(
	contextUsage: CouncilContextUsage | undefined,
): string | undefined {
	if (contextUsage === undefined) {
		return undefined;
	}
	const tokensText =
		contextUsage.tokens === null ? "?" : formatTokenCount(contextUsage.tokens);
	return `${tokensText}/${formatTokenCount(contextUsage.contextWindow)}`;
}

/** Selects context pressure colors using the subagent threshold contract. */
function formatCouncilContextUsageColor(
	contextUsage: CouncilContextUsage | undefined,
): ThemeColor | undefined {
	if (contextUsage?.tokens === undefined || contextUsage.tokens === null) {
		return undefined;
	}
	const usedPercent =
		contextUsage.contextWindow > 0
			? (contextUsage.tokens / contextUsage.contextWindow) * PERCENT_FACTOR
			: null;
	if (usedPercent === null) {
		return undefined;
	}
	if (usedPercent >= CONTEXT_ERROR_USED_PERCENT) {
		return "error";
	}
	if (usedPercent >= CONTEXT_WARNING_USED_PERCENT) {
		return "warning";
	}
	return undefined;
}

/** Formats token counts using the compact subagent row convention. */
function formatTokenCount(tokens: number): string {
	if (tokens < TOKEN_THOUSAND) {
		return String(Math.round(tokens));
	}
	const thousands = tokens / TOKEN_THOUSAND;
	return Number.isInteger(thousands)
		? `${thousands}k`
		: `${thousands.toFixed(TOKEN_FRACTION_DIGITS)}k`;
}

/** Selects the neutral identity color for a participant label. */
function formatParticipantLabelColor(label: "A" | "B"): ThemeColor {
	return label === "A" ? "accent" : "toolOutput";
}

/** Formats one council progress event as plain parts for fixed-width rendering. */
function formatCouncilEventLineParts(
	event: CouncilProgressEvent,
	textLimit?: number,
): FixedLinePart[] {
	const parts: FixedLinePart[] = [
		{
			text: formatCouncilEventIconText(event.kind),
			color: formatCouncilEventIconColor(event.kind),
		},
		{ text: " " },
		...formatCouncilEventTitleParts(event),
	];
	if (event.text === undefined) {
		return parts;
	}
	parts.push(
		{ text: " " },
		{
			text: formatCouncilEventPreviewText(event.text, textLimit),
			color: "dim",
			truncate: true,
		},
	);
	return parts;
}

/** Formats event title parts while keeping participant identity separate from status semantics. */
function formatCouncilEventTitleParts(
	event: CouncilProgressEvent,
): FixedLinePart[] {
	const match = PARTICIPANT_TITLE_PATTERN.exec(event.title);
	if (match === null) {
		return [{ text: event.title, color: formatCouncilEventTitleColor(event) }];
	}

	const label = match[1] as "A" | "B";
	const rest = match[2];
	const parts: FixedLinePart[] = [
		{ text: label, color: formatParticipantLabelColor(label) },
	];
	if (rest !== undefined && rest.length > 0) {
		parts.push({ text: " " }, ...formatCouncilEventRestParts(rest, event));
	}
	return parts;
}

/** Formats the non-label part of one participant event title. */
function formatCouncilEventRestParts(
	rest: string,
	event: CouncilProgressEvent,
): FixedLinePart[] {
	const [firstWord, ...remainingWords] = rest.split(" ");
	if (isParticipantStatusWord(firstWord)) {
		return [
			{ text: firstWord, color: formatParticipantStatusColor(firstWord) },
			...(remainingWords.length > 0
				? ([
						{ text: " " },
						{
							text: remainingWords.join(" "),
							color: formatCouncilEventTitleColor(event),
						},
					] satisfies FixedLinePart[])
				: []),
		];
	}
	return [{ text: rest, color: formatCouncilEventTitleColor(event) }];
}

/** Returns true for participant status tokens that deserve semantic coloring. */
function isParticipantStatusWord(
	value: string | undefined,
): value is "AGREE" | "DIFF" | "NEED_INFO" {
	return value === "AGREE" || value === "DIFF" || value === "NEED_INFO";
}

/** Selects the color for a participant status token. */
function formatParticipantStatusColor(
	status: "AGREE" | "DIFF" | "NEED_INFO",
): ThemeColor {
	return status === "AGREE" ? "success" : "warning";
}

/** Selects a title color that does not override participant identity. */
function formatCouncilEventTitleColor(event: CouncilProgressEvent): ThemeColor {
	if (event.kind === "retry") {
		return "warning";
	}
	if (event.kind === "error") {
		return "error";
	}
	if (event.kind === "success") {
		return "success";
	}
	return "accent";
}

/** Selects the uncolored icon text for a council event kind. */
function formatCouncilEventIconText(
	kind: CouncilProgressEvent["kind"],
): string {
	if (kind === "request") {
		return "→";
	}
	if (kind === "response") {
		return "←";
	}
	if (kind === "retry" || kind === "error") {
		return "!";
	}
	if (kind === "success") {
		return "✓";
	}
	if (kind === "tool_call") {
		return "↳";
	}
	if (kind === "tool_result") {
		return "↵";
	}
	return "•";
}

/** Selects the theme color for a council event icon. */
function formatCouncilEventIconColor(
	kind: CouncilProgressEvent["kind"],
): ThemeColor {
	if (kind === "request") {
		return "muted";
	}
	if (kind === "response" || kind === "success") {
		return "success";
	}
	if (kind === "tool_call" || kind === "tool_result") {
		return "toolOutput";
	}
	if (kind === "retry") {
		return "warning";
	}
	if (kind === "error") {
		return "error";
	}
	return "toolOutput";
}

/** Normalizes one structured event row before optional fixed-width clipping. */
function formatCouncilEventPreviewText(
	value: string,
	maxWidth?: number,
): string {
	const normalizedValue = normalizeCollapsedToolText(value);
	return maxWidth === undefined
		? normalizedValue
		: truncateTextByWidth(normalizedValue, maxWidth, "…");
}

/** Formats the currently configured keys for expanding collapsed tool results. */
function formatToolExpandKeybindingText(): string {
	return getKeybindings().getKeys(EXPAND_TOOL_RESULT_KEYBINDING).join("/");
}

/** Renders persisted participant rows plus bounded wrapped answer preview. */
class CollapsedCouncilProgress implements Component {
	public constructor(
		private readonly participantLines: readonly FixedLinePart[][],
		private readonly answerPreview: CollapsedCouncilAnswer | undefined,
		private readonly theme: Theme,
	) {}

	/** Renders all participant rows and the answer preview within the provided width. */
	public render(width: number): string[] {
		const lines = this.participantLines.map((line) =>
			renderFixedLine(line, width, this.theme),
		);
		if (this.answerPreview !== undefined) {
			lines.push(...this.answerPreview.render(width));
		}
		return lines;
	}

	/** Keeps the component compatible with the TUI invalidation contract. */
	public invalidate(): void {}
}

/** Renders collapsed council output and the standard expansion hint when content is hidden. */
class CollapsedCouncilAnswer implements Component {
	private readonly answer: string;
	private readonly label: "Council" | "Error";
	private readonly theme: Theme;
	private readonly isError: boolean;
	private readonly previewLineBudget: number;

	public constructor(options: {
		readonly answer: string;
		readonly label: "Council" | "Error";
		readonly theme: Theme;
		readonly isError: boolean;
		readonly previewLineBudget?: number;
	}) {
		this.answer = normalizeCollapsedToolText(options.answer);
		this.label = options.label;
		this.theme = options.theme;
		this.isError = options.isError;
		this.previewLineBudget =
			options.previewLineBudget ?? COLLAPSED_COUNCIL_PREVIEW_LINES;
	}

	/** Returns the first Pi-rendered visual lines plus a hidden-line summary when needed. */
	public render(width: number): string[] {
		const wrappedLines = this.renderAnswerVisualLines(width);
		const previewLines = wrappedLines.slice(0, this.previewLineBudget);
		const hiddenLineCount = wrappedLines.length - previewLines.length;
		if (hiddenLineCount <= 0) {
			return previewLines;
		}

		previewLines.push(
			renderHiddenLineHint({
				hiddenLineCount,
				totalLineCount: wrappedLines.length,
				width,
				theme: this.theme,
			}),
		);
		return previewLines;
	}

	/** Delegates width-aware wrapping to Pi Text rendering. */
	private renderAnswerVisualLines(width: number): readonly string[] {
		const labelColor = this.isError ? "error" : "accent";
		const text = `${this.theme.fg(labelColor, `${this.label}:`)} ${this.theme.fg("dim", this.answer)}`;
		return new Text(text, 0, 0).render(width);
	}

	/** Keeps the component compatible with the TUI invalidation contract. */
	public invalidate(): void {}
}

/** Selects a readable singular or plural word for hidden-line status. */
function formatLineWord(lineCount: number): string {
	return lineCount === 1 ? "line" : "lines";
}

/** Renders the standard collapsed-output summary with the active Pi expansion key. */
function renderHiddenLineHint(options: {
	readonly hiddenLineCount: number;
	readonly totalLineCount: number;
	readonly width: number;
	readonly theme: Theme;
}): string {
	const hint =
		options.theme.fg(
			"muted",
			`... (${options.hiddenLineCount} more ${formatLineWord(options.hiddenLineCount)}, ${options.totalLineCount} total, `,
		) +
		options.theme.fg("dim", formatToolExpandKeybindingText()) +
		options.theme.fg("muted", " to expand)");
	return truncateToWidth(hint, options.width, "...");
}

/** Renders fixed lines without wrapping into extra terminal rows. */
class FixedLines implements Component {
	public constructor(
		private readonly lines: readonly (readonly FixedLinePart[])[],
		private readonly theme: Theme,
	) {}

	/** Returns lines clipped by visible terminal columns before color is applied. */
	public render(width: number): string[] {
		return this.lines.map((line) => renderFixedLine(line, width, this.theme));
	}

	/** Keeps the component compatible with the TUI invalidation contract. */
	public invalidate(): void {}
}

/** Renders one line by clipping raw text first, then applying theme colors. */
function renderFixedLine(
	parts: readonly FixedLinePart[],
	width: number,
	theme: Theme,
): string {
	let remainingWidth = width;
	let renderedLine = "";
	for (const part of parts) {
		if (remainingWidth <= 0) {
			break;
		}

		const partText =
			part.truncate === true
				? truncateTextByWidth(part.text, remainingWidth, "…")
				: sliceTextByWidth(part.text, remainingWidth);
		if (partText.length === 0) {
			continue;
		}

		const styledText =
			part.color !== undefined
				? theme.fg(
						part.color,
						part.bold === true ? theme.bold(partText) : partText,
					)
				: partText;
		renderedLine += styledText;
		remainingWidth -= visibleWidth(partText);
	}
	return renderedLine;
}

/** Joins all text parts from a tool result for council rendering. */
function getResultText(
	result: AgentToolResult<unknown> | undefined,
): string | undefined {
	const content = result?.content;
	if (!Array.isArray(content)) {
		return undefined;
	}
	const text = content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	return text.length > 0 ? text : undefined;
}
