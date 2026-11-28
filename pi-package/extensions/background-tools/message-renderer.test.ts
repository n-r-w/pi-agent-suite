import { afterEach, describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import {
	createEventBus,
	type ExtensionAPI,
	type MessageRenderer,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	resetCapabilitiesCache,
	setCapabilities,
} from "@earendil-works/pi-tui";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
} from "../../shared/background-tasks/contracts.ts";
import { formatBackgroundCallbackPayload } from "../../shared/background-tasks/runner.ts";
import backgroundTools from "./index.ts";
import { createBackgroundTaskResultRenderer } from "./message-renderer.ts";

const ONE_BY_ONE_PNG_BASE64 = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
	"hex",
).toString("base64");

function createTheme(options?: { readonly markBg?: boolean }): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) =>
			options?.markBg ? `[bg:${text}]` : text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

const RENDER_OPTIONS = {
	expanded: true,
	outputPad: 1,
	keyText: () => "ctrl+o",
	keyHint: (_id: string, desc: string) => `ctrl+o ${desc}`,
};

function createImageCallbackMessage(text?: string) {
	const payload = formatBackgroundCallbackPayload({
		taskId: "bg-img-1",
		toolName: "mcp_render_img",
		label: "mcp_render_img",
		status: "completed",
		durationMs: 420,
		error: undefined,
		result: {
			content: [
				...(text === undefined ? [] : [{ type: "text" as const, text }]),
				{
					type: "image" as const,
					data: ONE_BY_ONE_PNG_BASE64,
					mimeType: "image/png",
				},
			],
			details: {},
		},
	});
	const details: BackgroundTaskResultDetails = {
		taskId: "bg-img-1",
		toolName: "mcp_render_img",
		label: "mcp_render_img",
		status: "completed",
		durationMs: 420,
		...(payload.summary === undefined ? {} : { summary: payload.summary }),
	};
	return {
		role: "custom" as const,
		customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
		content: payload.content,
		display: true,
		details,
		timestamp: 1,
	};
}

afterEach(() => {
	resetCapabilitiesCache();
});

describe("background-task-result image rendering", () => {
	test("expanded view renders both text and Kitty image sequence outside Box padding when terminal supports images", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const renderer = createBackgroundTaskResultRenderer(() => ({
			terminal: { showImages: true, imageWidthCells: 40 },
		}));
		const component = renderer(
			createImageCallbackMessage("Rendered chart text"),
			{ ...RENDER_OPTIONS, expanded: true },
			createTheme({ markBg: true }),
		);
		const lines = component?.render(100) ?? [];
		const joined = lines.join("\n");

		expect(stripVTControlCharacters(joined)).toContain("Rendered chart text");
		expect(joined).toContain("\x1b_G");
		// Image sequence line must not be wrapped inside Box background filler.
		const imageLine = lines.find((line) => line.includes("\x1b_G"));
		expect(imageLine).toBeDefined();
		expect(imageLine?.startsWith("[bg:")).toBe(false);
	});

	test("compact view stays text-only without image sequences and shows expand hint", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const renderer = createBackgroundTaskResultRenderer(() => ({
			terminal: { showImages: true },
		}));
		const component = renderer(
			createImageCallbackMessage("Short caption"),
			{ ...RENDER_OPTIONS, expanded: false },
			createTheme(),
		);
		const lines = component?.render(100) ?? [];
		const joined = lines.join("\n");
		const plain = stripVTControlCharacters(joined);

		expect(joined).not.toContain("\x1b_G");
		expect(plain).toContain("Short caption");
		expect(plain).toContain("to expand");
	});

	test("renders readable text fallback instead of image sequences when terminal.showImages is false or unsupported", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const disabledRenderer = createBackgroundTaskResultRenderer(() => ({
			terminal: { showImages: false },
		}));
		const message = createImageCallbackMessage("Fallback caption");

		for (const expanded of [false, true]) {
			const lines =
				disabledRenderer(
					message,
					{ ...RENDER_OPTIONS, expanded },
					createTheme(),
				)?.render(100) ?? [];
			const joined = lines.join("\n");
			const plain = stripVTControlCharacters(joined);
			expect(joined).not.toContain("\x1b_G");
			expect(plain).toContain("Fallback caption");
			expect(plain).toContain("[image/png]");
			expect(plain).toContain("1x1");
		}

		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const unsupportedRenderer = createBackgroundTaskResultRenderer(() => ({
			terminal: { showImages: true },
		}));
		const unsupportedPlain = stripVTControlCharacters(
			unsupportedRenderer(
				message,
				{ ...RENDER_OPTIONS, expanded: true },
				createTheme(),
			)
				?.render(100)
				.join("\n") ?? "",
		);
		expect(unsupportedPlain).toContain("Fallback caption");
		expect(unsupportedPlain).toContain("[image/png]");
		expect(unsupportedPlain).toContain("1x1");
	});

	test("renders image-only responses cleanly in both enabled and disabled image modes", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const message = createImageCallbackMessage(undefined);

		const enabledLines =
			createBackgroundTaskResultRenderer(() => ({
				terminal: { showImages: true },
			}))(
				message,
				{ ...RENDER_OPTIONS, expanded: true },
				createTheme(),
			)?.render(100) ?? [];
		expect(enabledLines.join("\n")).toContain("\x1b_G");

		const disabledPlain = stripVTControlCharacters(
			createBackgroundTaskResultRenderer(() => ({
				terminal: { showImages: false },
			}))(message, { ...RENDER_OPTIONS, expanded: true }, createTheme())
				?.render(100)
				.join("\n") ?? "",
		);
		expect(disabledPlain).toContain("[image/png]");
		expect(disabledPlain).toContain("1x1");
	});

	test("backgroundTools reads pi.getSettings lazily at message render time rather than extension load time", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		let throwOnGetSettings = true;
		let settingsCalls = 0;
		const renderers = new Map<string, MessageRenderer<unknown>>();
		const pi = {
			events: createEventBus(),
			on(): void {},
			registerTool(): void {},
			registerCommand(): void {},
			registerMessageRenderer(
				customType: string,
				renderer: MessageRenderer<unknown>,
			): void {
				renderers.set(customType, renderer);
			},
			getSettings() {
				settingsCalls += 1;
				if (throwOnGetSettings) {
					throw new Error("settings unavailable at load time");
				}
				return { terminal: { showImages: false } };
			},
		} as unknown as ExtensionAPI;

		backgroundTools(pi, { env: {} });
		expect(settingsCalls).toBe(0);

		throwOnGetSettings = false;
		const renderer = renderers.get(BACKGROUND_TASK_RESULT_CUSTOM_TYPE);
		if (renderer === undefined) {
			throw new Error("expected registered background-task-result renderer");
		}
		const lines =
			renderer(
				createImageCallbackMessage("Lazy settings"),
				{ ...RENDER_OPTIONS, expanded: true },
				createTheme(),
			)?.render(100) ?? [];
		expect(settingsCalls).toBeGreaterThan(0);
		expect(lines.join("\n")).not.toContain("\x1b_G");
		expect(stripVTControlCharacters(lines.join("\n"))).toContain("[image/png]");
	});

	test("preserves server text ending with a parenthesized image count on Ctrl+O and in fallback views", () => {
		const serverText = "Original inventory:\n(2 images)";
		const message = createImageCallbackMessage(serverText);

		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const enabledRenderer = createBackgroundTaskResultRenderer(() => ({
			terminal: { showImages: true },
		}));

		const expandedLines =
			enabledRenderer(
				message,
				{ ...RENDER_OPTIONS, expanded: true },
				createTheme(),
			)?.render(100) ?? [];
		const expandedPlain = stripVTControlCharacters(expandedLines.join("\n"));
		expect(expandedLines.join("\n")).toContain("\x1b_G");
		expect(expandedPlain).toContain("Original inventory:");
		expect(expandedPlain).toContain("(2 images)");

		const compactLines =
			enabledRenderer(
				message,
				{ ...RENDER_OPTIONS, expanded: false },
				createTheme(),
			)?.render(100) ?? [];
		const compactPlain = stripVTControlCharacters(compactLines.join("\n"));
		expect(compactLines.join("\n")).not.toContain("\x1b_G");
		expect(compactPlain).toContain("Original inventory:");
		expect(compactPlain).toContain("(2 images)");
		expect(compactPlain).toContain("to expand");

		const disabledRenderer = createBackgroundTaskResultRenderer(() => ({
			terminal: { showImages: false },
		}));
		const disabledExpandedPlain = stripVTControlCharacters(
			disabledRenderer(
				message,
				{ ...RENDER_OPTIONS, expanded: true },
				createTheme(),
			)
				?.render(100)
				.join("\n") ?? "",
		);
		expect(disabledExpandedPlain).toContain("Original inventory:");
		expect(disabledExpandedPlain).toContain("(2 images)");
		expect(disabledExpandedPlain).toContain("[image/png]");
		expect(disabledExpandedPlain).toContain("1x1");
	});
});
