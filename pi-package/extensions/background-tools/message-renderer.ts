import { stripVTControlCharacters } from "node:util";
import {
	getMarkdownTheme,
	type MessageRenderer,
	type MessageRenderOptions,
	type Theme,
	truncateToVisualLines,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	Container,
	getCapabilities,
	getImageDimensions,
	Image,
	imageFallback,
	Markdown,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type {
	BackgroundTaskResultDetails,
	BackgroundTaskTerminalStatus,
} from "../../shared/background-tasks/contracts.ts";
import { truncateTextByWidth } from "../../shared/display-width.ts";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";

const COLLAPSED_PREVIEW_LINES = 4;
const DEFAULT_IMAGE_WIDTH_CELLS = 60;
const MILLISECONDS_PER_SECOND = 1_000;
const DURATION_DECIMALS = 1;
const STATUS_VALUES = new Set<string>(["completed", "failed", "aborted"]);

/** Subset of Pi settings read lazily for terminal image rendering. */
export interface TerminalImageSettings {
	readonly terminal?:
		| {
				readonly showImages?: boolean | undefined;
				readonly imageWidthCells?: number | undefined;
		  }
		| undefined;
}

interface ExtractedImagePart {
	readonly data: string | undefined;
	readonly mimeType: string | undefined;
}

interface RenderableImagePart {
	readonly data: string;
	readonly mimeType: string;
}

interface PartitionedImages {
	readonly renderable: readonly RenderableImagePart[];
	readonly fallbackLines: readonly string[];
}

/** Creates a renderer for background-task-result messages with lazy terminal image settings lookup. */
export function createBackgroundTaskResultRenderer(
	getSettings?: () => TerminalImageSettings | undefined,
): MessageRenderer<unknown> {
	return (message, options, theme) =>
		renderMessageWithSettings(message, options, theme, getSettings);
}

/** Renders background-task-result custom messages in compact and expanded views. */
export const renderBackgroundTaskResult: MessageRenderer<unknown> =
	createBackgroundTaskResultRenderer();

function renderMessageWithSettings(
	message: Parameters<MessageRenderer<unknown>>[0],
	options: MessageRenderOptions,
	theme: Theme,
	getSettings: (() => TerminalImageSettings | undefined) | undefined,
) {
	const details = parseBackgroundTaskResultDetails(message.details);
	if (details === undefined) {
		return undefined;
	}

	const background =
		details.status === "completed" ? "toolSuccessBg" : "toolErrorBg";
	const box = new Box(options.outputPad, 1, (text) =>
		theme.bg(background, text),
	);
	box.addChild(buildHeaderText(details, options.expanded, theme));

	const images = extractMessageImages(message.content);
	const imageWidthCells = resolveImageWidthCells(
		getSettings?.()?.terminal?.imageWidthCells,
	);
	const canRenderImages = resolveCanRenderImages(
		images.length,
		getSettings?.()?.terminal?.showImages,
	);
	const partitioned = partitionImages(images, canRenderImages);
	const bodyText = resolveBodyText({
		details,
		content: message.content,
		expanded: options.expanded,
		imageCount: images.length,
	});

	if (options.expanded) {
		return buildExpandedResult({
			box,
			bodyText,
			partitioned,
			imageWidthCells,
			theme,
		});
	}

	const compactText = buildCompactBodyText(
		bodyText,
		partitioned.fallbackLines,
		partitioned.renderable.length,
	);
	if (compactText.length > 0 || partitioned.renderable.length > 0) {
		appendCompactBodyContent({
			container: box,
			bodyText: compactText,
			status: details.status,
			forceExpandHint: partitioned.renderable.length > 0,
			options,
			theme,
		});
	}
	return box;
}

function buildExpandedResult(params: {
	readonly box: Box;
	readonly bodyText: string;
	readonly partitioned: PartitionedImages;
	readonly imageWidthCells: number;
	readonly theme: Theme;
}) {
	const { box, bodyText, partitioned, imageWidthCells, theme } = params;
	if (bodyText.length > 0) {
		box.addChild(new Markdown(bodyText, 0, 0, getMarkdownTheme()));
	}
	if (partitioned.fallbackLines.length > 0) {
		box.addChild(
			new Text(
				theme.fg("toolOutput", partitioned.fallbackLines.join("\n")),
				0,
				0,
			),
		);
	}
	if (partitioned.renderable.length === 0) {
		return box;
	}
	const container = new Container();
	container.addChild(box);
	for (const img of partitioned.renderable) {
		container.addChild(new Spacer(1));
		container.addChild(
			new Image(
				img.data,
				img.mimeType,
				{ fallbackColor: (text) => theme.fg("toolOutput", text) },
				{ maxWidthCells: imageWidthCells },
			),
		);
	}
	return container;
}

function resolveCanRenderImages(
	imageCount: number,
	showImagesSetting: boolean | undefined,
): boolean {
	if (imageCount === 0 || showImagesSetting === false) {
		return false;
	}
	return getCapabilities().images !== null;
}

function partitionImages(
	images: readonly ExtractedImagePart[],
	canRenderImages: boolean,
): PartitionedImages {
	const renderable: RenderableImagePart[] = [];
	const fallbackLines: string[] = [];
	for (const img of images) {
		if (
			canRenderImages &&
			img.data !== undefined &&
			img.mimeType !== undefined
		) {
			renderable.push({ data: img.data, mimeType: img.mimeType });
		} else {
			fallbackLines.push(buildImageFallbackText(img.data, img.mimeType));
		}
	}
	return { renderable, fallbackLines };
}

function resolveImageWidthCells(raw: unknown): number {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
		return Math.floor(raw);
	}
	return DEFAULT_IMAGE_WIDTH_CELLS;
}

function buildImageFallbackText(
	data: string | undefined,
	mimeType: string | undefined,
): string {
	const resolvedMime = mimeType ?? "image/unknown";
	const dims =
		data !== undefined && mimeType !== undefined
			? (getImageDimensions(data, mimeType) ?? undefined)
			: undefined;
	return imageFallback(resolvedMime, dims);
}

function formatExpectedImageNote(imageCount: number): string {
	return imageCount === 1 ? "(1 image)" : `(${imageCount} images)`;
}

function stripSyntheticSummaryImageNote(
	summaryText: string,
	contentBody: string,
	imageCount: number,
): string {
	const expectedNote = formatExpectedImageNote(imageCount);
	if (
		summaryText === expectedNote &&
		(contentBody.length === 0 || contentBody === expectedNote)
	) {
		return "";
	}
	const suffix = `\n${expectedNote}`;
	if (
		summaryText.endsWith(suffix) &&
		(contentBody.length === 0 || summaryText === `${contentBody}${suffix}`)
	) {
		return summaryText.slice(0, -suffix.length).trim();
	}
	return summaryText;
}

function buildCompactBodyText(
	bodyText: string,
	fallbackLines: readonly string[],
	renderableImageCount: number,
): string {
	const parts: string[] = [];
	if (bodyText.length > 0) {
		parts.push(bodyText);
	}
	if (fallbackLines.length > 0) {
		parts.push(...fallbackLines);
	} else if (renderableImageCount > 0 && bodyText.length === 0) {
		parts.push(
			renderableImageCount === 1
				? "(1 image)"
				: `(${renderableImageCount} images)`,
		);
	}
	return parts.join("\n");
}

function buildHeaderText(
	details: BackgroundTaskResultDetails,
	expanded: boolean,
	theme: Theme,
): Component {
	const icon = renderStatusIcon(details.status, theme);
	const duration = formatDuration(details.durationMs);
	const label = expanded
		? details.label
		: normalizeTerminalDisplayText(details.label);
	const prefix = [
		icon,
		" ",
		theme.bold("background"),
		" ",
		theme.fg("accent", details.toolName),
		" ",
		theme.fg("muted", `#${details.taskId}`),
		" ",
		theme.fg("dim", `(${duration})`),
	].join("");
	const suffix = label.length > 0 ? ` — ${label}` : "";
	if (expanded) {
		return new Text(prefix + theme.fg("muted", suffix), 0, 0);
	}
	const prefixWidth = visibleWidth(prefix);
	return {
		render(width) {
			if (width <= prefixWidth) {
				return [
					truncateTextByWidth(stripVTControlCharacters(prefix) + suffix, width),
				];
			}
			return [
				prefix +
					theme.fg("muted", truncateTextByWidth(suffix, width - prefixWidth)),
			];
		},
		invalidate() {},
	};
}

function appendCompactBodyContent(params: {
	readonly container: Box;
	readonly bodyText: string;
	readonly status: BackgroundTaskTerminalStatus;
	readonly forceExpandHint: boolean;
	readonly options: MessageRenderOptions;
	readonly theme: Theme;
}): void {
	const { container, bodyText, status, forceExpandHint, options, theme } =
		params;
	const rawLines = bodyText
		.split("\n")
		.map((line) => normalizeTerminalDisplayText(line))
		.filter((line) => line.length > 0);
	const color = status === "completed" ? "toolOutput" : "error";
	const text = rawLines.map((line) => theme.fg(color, line)).join("\n");
	container.addChild({
		render(width) {
			const { visualLines, skippedCount } =
				text.length > 0
					? truncateToVisualLines(
							text,
							COLLAPSED_PREVIEW_LINES,
							width,
							0,
							"start",
						)
					: { visualLines: [], skippedCount: 0 };
			if (skippedCount === 0 && !forceExpandHint) {
				return visualLines;
			}
			const hint =
				skippedCount > 0
					? theme.fg("muted", `... (${skippedCount} more lines, `) +
						options.keyHint("app.tools.expand", "to expand") +
						theme.fg("muted", ")")
					: theme.fg("muted", "... (") +
						options.keyHint("app.tools.expand", "to expand") +
						theme.fg("muted", ")");
			return [...visualLines, truncateToWidth(hint, width)];
		},
		invalidate() {},
	});
}

function renderStatusIcon(
	status: BackgroundTaskTerminalStatus,
	theme: Theme,
): string {
	if (status === "completed") {
		return theme.fg("success", "✓");
	}
	if (status === "aborted") {
		return theme.fg("warning", "■");
	}
	return theme.fg("error", "✗");
}

function resolveBodyText(params: {
	readonly details: BackgroundTaskResultDetails;
	readonly content: unknown;
	readonly expanded: boolean;
	readonly imageCount: number;
}): string {
	const { details, content, expanded, imageCount } = params;
	const contentBody = stripBackgroundHeader(extractMessageText(content));
	const trimmedSummary = details.summary?.trim() ?? "";
	const baseText = resolveBaseBodyText({
		contentBody,
		trimmedSummary,
		expanded,
		imageCount,
	});
	return appendMissingError(baseText, details.error);
}

function resolveBaseBodyText(params: {
	readonly contentBody: string;
	readonly trimmedSummary: string;
	readonly expanded: boolean;
	readonly imageCount: number;
}): string {
	const { contentBody, trimmedSummary, expanded, imageCount } = params;
	if (imageCount === 0) {
		return resolveTextOnlyBaseBody(contentBody, trimmedSummary, expanded);
	}
	const expectedNote = formatExpectedImageNote(imageCount);
	if (expanded) {
		const rawExpanded = contentBody.length > 0 ? contentBody : trimmedSummary;
		if (
			rawExpanded === expectedNote &&
			(trimmedSummary.length === 0 || trimmedSummary === expectedNote)
		) {
			return "";
		}
		return rawExpanded;
	}
	if (trimmedSummary.length === 0) {
		return contentBody === expectedNote ? "" : contentBody;
	}
	return stripSyntheticSummaryImageNote(
		trimmedSummary,
		contentBody,
		imageCount,
	);
}

function resolveTextOnlyBaseBody(
	contentBody: string,
	trimmedSummary: string,
	expanded: boolean,
): string {
	if (trimmedSummary.length === 0) {
		return contentBody;
	}
	if (expanded && contentBody.length > 0 && contentBody !== trimmedSummary) {
		return contentBody;
	}
	return trimmedSummary;
}

function appendMissingError(
	baseText: string,
	error: string | undefined,
): string {
	const trimmedError = error?.trim() ?? "";
	if (trimmedError.length === 0) {
		return baseText;
	}
	if (baseText.length === 0) {
		return trimmedError;
	}
	return baseText.includes(trimmedError)
		? baseText
		: `${baseText}\n\nError: ${trimmedError}`;
}

function stripBackgroundHeader(text: string): string {
	if (!text.startsWith("[background:")) {
		return text;
	}
	const separatorIndex = text.indexOf("\n\n");
	if (separatorIndex === -1) {
		return text;
	}
	return text.slice(separatorIndex + 2).trim();
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return "";
	}
	const parts: string[] = [];
	for (const item of content) {
		if (
			typeof item === "object" &&
			item !== null &&
			(item as { readonly type?: unknown }).type === "text" &&
			typeof (item as { readonly text?: unknown }).text === "string"
		) {
			parts.push((item as { readonly text: string }).text);
		}
	}
	return parts.join("\n").trim();
}

function extractMessageImages(content: unknown): ExtractedImagePart[] {
	if (!Array.isArray(content)) {
		return [];
	}
	const images: ExtractedImagePart[] = [];
	for (const item of content) {
		if (
			typeof item === "object" &&
			item !== null &&
			(item as { readonly type?: unknown }).type === "image"
		) {
			const rawData = (item as { readonly data?: unknown }).data;
			const rawMime = (item as { readonly mimeType?: unknown }).mimeType;
			images.push({
				data:
					typeof rawData === "string" && rawData.length > 0
						? rawData
						: undefined,
				mimeType:
					typeof rawMime === "string" && rawMime.length > 0
						? rawMime
						: undefined,
			});
		}
	}
	return images;
}

function formatDuration(durationMs: number): string {
	if (durationMs < MILLISECONDS_PER_SECOND) {
		return `${Math.round(durationMs)}ms`;
	}
	return `${(durationMs / MILLISECONDS_PER_SECOND).toFixed(DURATION_DECIMALS)}s`;
}

function parseBackgroundTaskResultDetails(
	raw: unknown,
): BackgroundTaskResultDetails | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return undefined;
	}
	const record = raw as Record<string, unknown>;
	const taskId = record["taskId"];
	const toolName = record["toolName"];
	const label = record["label"];
	const status = record["status"];
	const durationMs = record["durationMs"];
	const summary = record["summary"];
	const error = record["error"];

	if (
		typeof taskId !== "string" ||
		typeof toolName !== "string" ||
		typeof label !== "string" ||
		typeof status !== "string" ||
		!STATUS_VALUES.has(status) ||
		typeof durationMs !== "number" ||
		!Number.isFinite(durationMs) ||
		durationMs < 0
	) {
		return undefined;
	}
	if (summary !== undefined && typeof summary !== "string") {
		return undefined;
	}
	if (error !== undefined && typeof error !== "string") {
		return undefined;
	}

	return {
		taskId,
		toolName,
		label,
		status: status as BackgroundTaskTerminalStatus,
		durationMs,
		...(summary === undefined ? {} : { summary }),
		...(error === undefined ? {} : { error }),
	};
}
