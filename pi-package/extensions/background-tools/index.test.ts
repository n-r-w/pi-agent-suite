import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	type AgentEndEvent,
	type BashOperations,
	type BoundaryResult,
	type CustomEntryDraft,
	createBashToolDefinition,
	createEventBus,
	createSyntheticSourceInfo,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	initTheme,
	type MessageRenderer,
	type TerminalInputHandler,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Text,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { createTempDir } from "../../../test/support/temp-dir.ts";
import { createToolRenderContext } from "../../../test/support/tool-render-context.ts";
import { AGENT_SUITE_DIR_ENV } from "../../shared/agent-suite-storage.ts";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
	RUN_SUBAGENT_ABORT_CHANNEL,
	RUN_SUBAGENT_LIST_CHANNEL,
} from "../../shared/background-tasks/contracts.ts";
import { getBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import { getOrCreateRpcBackgroundCoordinator } from "../../shared/background-tasks/rpc-coordinator.ts";
import { CHILD_AGENT_PROCESS_ENV } from "../../shared/child-agent-environment.ts";
import backgroundTools from "./index.ts";
import { renderBackgroundTaskResult } from "./message-renderer.ts";

// Matches the reason and duration in a manual Bash transition notice.
const MANUAL_TRANSITION_METADATA = /manual, elapsed \d+ms/;

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface WidgetUpdate {
	readonly key: string;
	readonly content:
		| string[]
		| ((tui: TUI, theme: Theme) => { render(width: number): string[] })
		| undefined;
}

function createTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

function createFakeExtensionHost(options?: {
	readonly hasUI?: boolean;
	readonly mode?: ExtensionToolContext["mode"];
	readonly settings?: {
		readonly shellCommandPrefix?: string;
		readonly shellPath?: string;
	};
	readonly throwOnGetSettings?: boolean;
	readonly nativeBash?: boolean;
	readonly onSelect?: (
		title: string,
		items: string[],
	) => Promise<string | undefined> | string | undefined;
}): {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionToolContext;
	readonly tools: Map<string, ToolDefinition>;
	readonly commands: Map<
		string,
		{ readonly handler: (args: string, ctx: ExtensionContext) => Promise<void> }
	>;
	readonly renderers: Map<string, MessageRenderer<unknown>>;
	readonly sentMessages: Array<{
		readonly message: unknown;
		readonly options: unknown;
	}>;
	readonly notifications: Array<{
		readonly message: string;
		readonly type: string;
	}>;
	readonly widgetUpdates: WidgetUpdate[];
	readonly terminalListeners: Set<TerminalInputHandler>;
	readonly emitLifecycle: (
		eventName: string,
		event: unknown,
		ctxOverride?: Partial<ExtensionContext>,
	) => Promise<unknown>;
	readonly emitTerminalInput: (
		data: string,
	) => { consume?: boolean } | undefined;
} {
	const events = createEventBus();
	const handlers = new Map<string, EventHandler[]>();
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<
		string,
		{ readonly handler: (args: string, ctx: ExtensionContext) => Promise<void> }
	>();
	let activeTools: string[] = [];
	const nativeBash = options?.nativeBash
		? (createBashToolDefinition(process.cwd()) as ToolDefinition)
		: undefined;
	if (nativeBash) {
		tools.set("bash", nativeBash);
		activeTools.push("bash");
	}
	const nativeSource = createSyntheticSourceInfo("builtin:bash", {
		source: "builtin",
	});
	const extensionSource = createSyntheticSourceInfo("<inline:test>", {
		source: "inline",
	});
	const renderers = new Map<string, MessageRenderer<unknown>>();
	const sentMessages: Array<{
		readonly message: unknown;
		readonly options: unknown;
	}> = [];
	const notifications: Array<{
		readonly message: string;
		readonly type: string;
	}> = [];
	const widgetUpdates: WidgetUpdate[] = [];
	const terminalListeners = new Set<TerminalInputHandler>();
	let settingsThrow = options?.throwOnGetSettings ?? false;

	const pi = {
		events,
		on(eventName: string, handler: EventHandler): () => void {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
			return () =>
				handlers.set(
					eventName,
					(handlers.get(eventName) ?? []).filter((entry) => entry !== handler),
				);
		},
		registerTool(tool: ToolDefinition): void {
			tools.set(tool.name, tool);
			if (!activeTools.includes(tool.name)) {
				activeTools.push(tool.name);
			}
		},
		registerCommand(
			name: string,
			spec: {
				readonly handler: (
					args: string,
					ctx: ExtensionContext,
				) => Promise<void>;
			},
		): void {
			commands.set(name, spec);
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = [...names];
		},
		getAllTools: () =>
			[...tools.values()].map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				sourceInfo: tool === nativeBash ? nativeSource : extensionSource,
			})),
		registerMessageRenderer(
			customType: string,
			renderer: MessageRenderer<unknown>,
		): void {
			renderers.set(customType, renderer);
		},
		sendMessage(message: unknown, sendOptions?: unknown): void {
			sentMessages.push({ message, options: sendOptions });
		},
		getSettings() {
			if (settingsThrow) {
				throw new Error("Settings not initialized during load");
			}
			return options?.settings ?? {};
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI: options?.hasUI ?? true,
		mode: options?.mode ?? "tui",
		cwd: process.cwd(),
		signal: undefined,
		hasPendingMessages: () => false,
		sessionManager: {
			getBranch: () => [
				{
					type: "message",
					id: "calling-entry",
					message: { role: "assistant" },
				},
			],
			getSessionId: () => "test-session",
			getSessionFile: () => undefined,
		},
		ui: {
			select: async (title: string, items: string[]) =>
				options?.onSelect?.(title, items),
			notify(message: string, type = "info"): void {
				notifications.push({ message, type });
			},
			setWidget(key: string, content: WidgetUpdate["content"]): void {
				widgetUpdates.push({ key, content });
			},
			onTerminalInput(listener: TerminalInputHandler): () => void {
				terminalListeners.add(listener);
				return () => {
					terminalListeners.delete(listener);
				};
			},
		},
	} as unknown as ExtensionToolContext;

	return {
		pi,
		ctx,
		tools,
		commands,
		renderers,
		sentMessages,
		notifications,
		widgetUpdates,
		terminalListeners,
		async emitLifecycle(
			eventName: string,
			event: unknown,
			ctxOverride?: Partial<ExtensionContext>,
		): Promise<unknown> {
			settingsThrow = false;
			const effectiveCtx = { ...ctx, ...ctxOverride } as ExtensionContext;
			let result: unknown;
			for (const handler of handlers.get(eventName) ?? []) {
				result = (await handler(event, effectiveCtx)) ?? result;
			}
			return result;
		},
		emitTerminalInput(data: string) {
			for (const listener of [...terminalListeners]) {
				const res = listener(data);
				if (res?.consume) {
					return res;
				}
			}
			return undefined;
		},
	};
}

function renderLatestStatusWidget(
	widgetUpdates: readonly WidgetUpdate[],
	width = 100,
): string[] | undefined {
	const last = [...widgetUpdates]
		.reverse()
		.find((update) => update.key === "session-status-panel");
	if (last === undefined || last.content === undefined) {
		return undefined;
	}
	if (typeof last.content === "function") {
		return last.content({} as TUI, createTheme()).render(width);
	}
	return last.content;
}

function createAgentEndEvent(
	stopReason: "stop" | "aborted" | "error",
): AgentEndEvent {
	return {
		type: "agent_end",
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: 0,
					},
				},
				stopReason,
				timestamp: 1,
			},
		],
	};
}

let tempSuiteDir: { path: string; remove: () => void } | undefined;
let previousSuiteDirEnv: string | undefined;

function writeSuiteConfig(config: unknown): void {
	if (tempSuiteDir === undefined) {
		throw new Error("tempSuiteDir missing");
	}
	const dir = join(tempSuiteDir.path, "background-tools");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify(config), "utf8");
}

describe("background-tools extension", () => {
	beforeEach(() => {
		initTheme(undefined, false);
		previousSuiteDirEnv = process.env[AGENT_SUITE_DIR_ENV];
		tempSuiteDir = createTempDir("pi-bg-ext-");
		process.env[AGENT_SUITE_DIR_ENV] = tempSuiteDir.path;
	});

	afterEach(() => {
		if (previousSuiteDirEnv === undefined) {
			delete process.env[AGENT_SUITE_DIR_ENV];
		} else {
			process.env[AGENT_SUITE_DIR_ENV] = previousSuiteDirEnv;
		}
		tempSuiteDir?.remove();
		tempSuiteDir = undefined;
	});

	test("registers bash override without calling getSettings at load time, omits minimum:0, and validates wait_seconds", async () => {
		const host = createFakeExtensionHost({
			throwOnGetSettings: true,
			settings: { shellCommandPrefix: "export TEST_PREFIX_VAR=hello_prefix" },
		});

		backgroundTools(host.pi, { env: {} });
		await host.emitLifecycle("session_start", { type: "session_start" });

		const bashTool = host.tools.get("bash");
		expect(bashTool).toBeDefined();
		expect(host.renderers.has(BACKGROUND_TASK_RESULT_CUSTOM_TYPE)).toBe(true);
		expect(getBackgroundTaskCoordinator(host.pi)).toBeDefined();
		expect(bashTool?.constrainedSampling).toEqual({
			type: "json_schema",
			strict: "prefer",
		});

		const waitSecondsSchema = (
			bashTool?.parameters as {
				readonly properties?: Record<string, Record<string, unknown>>;
			}
		)?.properties?.["wait_seconds"];
		expect(waitSecondsSchema).toBeDefined();
		expect("minimum" in (waitSecondsSchema ?? {})).toBe(false);

		const outputProps = (
			bashTool?.outputSchema as {
				readonly properties?: Record<string, unknown>;
				readonly required?: readonly string[];
			}
		)?.properties;
		expect(outputProps).toHaveProperty("backgrounded");
		expect(outputProps).toHaveProperty("task_id");

		// Runtime validation rejects negative and NaN wait_seconds.
		await expect(
			bashTool?.execute(
				"c-bad",
				{ command: "echo hi", wait_seconds: -1 },
				undefined,
				undefined,
				host.ctx,
			),
		).rejects.toThrow("wait_seconds");

		// Lazy pi.getSettings() inside execute applies shellCommandPrefix.
		const result = await bashTool?.execute(
			"c-ok",
			{ command: 'printf "%s" "$TEST_PREFIX_VAR"' },
			undefined,
			undefined,
			host.ctx,
		);
		expect(result?.content[0]).toEqual({
			type: "text",
			text: "hello_prefix",
		});
		expect(result?.structuredContent).toMatchObject({
			output: "hello_prefix",
			exit_code: 0,
		});
	});

	test("bash renderCall and renderResult handle null args, Text/Container lastComponent, and partial output without a shortcut hint", async () => {
		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {} });
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bashTool = host.tools.get("bash");
		if (bashTool === undefined) {
			throw new Error("bash tool missing");
		}
		const theme = createTheme();

		// Null args must not throw or print "null".
		const nullCtx = createToolRenderContext({
			args: null,
			expanded: false,
			isError: false,
		});
		const c1 = bashTool.renderCall?.(
			{ command: null, timeout: null, background: null, wait_seconds: null },
			theme,
			nullCtx,
		);
		expect(c1).toBeDefined();
		const text1 = stripVTControlCharacters(c1?.render(80).join("\n") ?? "");
		expect(text1).not.toContain("null");

		// Transition Text -> Container -> Text across lastComponent reuse without throwing.
		const c2 = bashTool.renderCall?.(
			{ command: "sleep 10", background: true },
			theme,
			{ ...nullCtx, lastComponent: c1 },
		);
		expect(c2).toBeInstanceOf(Container);
		expect(stripVTControlCharacters(c2?.render(80).join("\n") ?? "")).toContain(
			"[background]",
		);

		const c3 = bashTool.renderCall?.(
			{ command: "echo ok", wait_seconds: null },
			theme,
			{ ...nullCtx, lastComponent: c2 },
		);
		expect(c3).toBeInstanceOf(Text);

		// Partial and final results do not repeat the shortcut shown in the status row.
		const partialCtx = {
			...createToolRenderContext({
				args: { command: "sleep 5" },
				expanded: false,
				isError: false,
			}),
			isPartial: true,
		};
		const partialRes = bashTool.renderResult?.(
			{ content: [{ type: "text", text: "running..." }], details: undefined },
			{ expanded: false, isPartial: true },
			theme,
			partialCtx,
		);
		expect(
			stripVTControlCharacters(partialRes?.render(80).join("\n") ?? ""),
		).not.toContain("press ctrl+b for background");

		const finalRes = bashTool.renderResult?.(
			{ content: [{ type: "text", text: "done" }], details: undefined },
			{ expanded: false, isPartial: false },
			theme,
			{ ...partialCtx, isPartial: false, lastComponent: partialRes },
		);
		expect(
			stripVTControlCharacters(finalRes?.render(80).join("\n") ?? ""),
		).not.toContain("press ctrl+b for background");

		// Text passed as lastComponent to renderResult must not crash.
		const safeFromText = bashTool.renderResult?.(
			{ content: [{ type: "text", text: "ok" }], details: undefined },
			{ expanded: true, isPartial: false },
			theme,
			{ ...partialCtx, isPartial: false, lastComponent: new Text("old", 0, 0) },
		);
		expect(safeFromText).toBeInstanceOf(Container);
	});

	test("supports configured custom shortcut, combined foreground+background status row, session_compact_failed, and session_start re-acquisition", async () => {
		writeSuiteConfig({
			shortcut: "ctrl+g",
			shortcutHintDelaySeconds: 0,
			waitTimeoutSeconds: 0,
		});
		const pendingResolvers: Array<(res: { exitCode: number | null }) => void> =
			[];
		const fakeOps: BashOperations = {
			exec: () =>
				new Promise((resolve) => {
					pendingResolvers.push(resolve);
				}),
		};

		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {}, bashOperations: fakeOps });
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bashTool = host.tools.get("bash");
		if (bashTool === undefined) {
			throw new Error("bash tool missing");
		}

		// The configured shortcut is shown in the status row, not in the tool result.
		const partialRes = bashTool.renderResult?.(
			{ content: [{ type: "text", text: "running" }], details: undefined },
			{ expanded: false, isPartial: true },
			createTheme(),
			{
				...createToolRenderContext({
					args: { command: "watch" },
					expanded: false,
					isError: false,
				}),
				isPartial: true,
			},
		);
		expect(
			stripVTControlCharacters(partialRes?.render(80).join("\n") ?? ""),
		).not.toContain("press ctrl+g for background");

		// Launch one immediate background task and one foreground task.
		const bgStart = await bashTool.execute(
			"bg-first",
			{ command: "cmd-bg", background: true },
			undefined,
			undefined,
			host.ctx,
		);
		const notice = bgStart.content[0];
		const noticeText = notice?.type === "text" ? notice.text : "";
		expect(noticeText).toContain("bg-1");
		expect(noticeText).not.toContain("cmd-bg");
		expect(noticeText).not.toContain("explicit");
		expect(noticeText).not.toContain("elapsed");
		const fgPromise = bashTool.execute(
			"fg-second",
			{ command: "cmd-fg" },
			undefined,
			undefined,
			host.ctx,
		);
		await Promise.resolve();

		const bothStatus = renderLatestStatusWidget(host.widgetUpdates)?.join("\n");
		expect(bothStatus).toContain("1 running");
		expect(bothStatus).toContain("Press Ctrl+G for background");

		// Default Ctrl+B is ignored; configured Ctrl+G (\x07) backgrounds foreground task.
		expect(host.emitTerminalInput("\x02")).toBeUndefined();
		expect(host.emitTerminalInput("\x07")).toEqual({ consume: true });
		await fgPromise;

		// Normal agent_end keeps background tasks alive.
		await host.emitLifecycle("agent_end", createAgentEndEvent("stop"));
		expect(renderLatestStatusWidget(host.widgetUpdates)?.join("\n")).toContain(
			"2 running",
		);

		// session_compact_failed flushes buffered callbacks.
		await host.emitLifecycle("session_before_compact", {
			type: "session_before_compact",
		});
		pendingResolvers[0]?.({ exitCode: 0 });
		pendingResolvers[1]?.({ exitCode: 0 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(host.sentMessages).toHaveLength(0);
		await host.emitLifecycle("session_compact_failed", {
			type: "session_compact_failed",
			aborted: false,
		});
		expect(host.sentMessages).toHaveLength(2);
		for (const sent of host.sentMessages) {
			expect(sent.options).toMatchObject({ triggerTurn: true });
		}

		// Re-acquires terminal input and status row after session_shutdown -> session_start.
		await host.emitLifecycle("session_shutdown", { type: "session_shutdown" });
		expect(host.terminalListeners.size).toBe(0);
		await host.emitLifecycle("session_start", { type: "session_start" });
		expect(host.terminalListeners.size).toBe(1);
		expect(getBackgroundTaskCoordinator(host.pi)).toBeDefined();
	});

	test.each([
		{ delaySeconds: undefined, delayMs: 5_000 },
		{ delaySeconds: 1.5, delayMs: 1_500 },
	])("delays the shortcut hint for each active foreground task ($delayMs ms)", async ({
		delaySeconds,
		delayMs,
	}) => {
		if (delaySeconds !== undefined) {
			writeSuiteConfig({ shortcutHintDelaySeconds: delaySeconds });
		}
		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {} });
		await host.emitLifecycle("session_start", { type: "session_start" });
		const coordinator = getBackgroundTaskCoordinator(host.pi);
		if (coordinator === undefined) {
			throw new Error("background task coordinator missing");
		}
		const startTask = (toolCallId: string) =>
			coordinator.registerForegroundTask({
				toolCallId,
				toolName: "bash",
				label: toolCallId,
				abortController: new AbortController(),
				onBackgroundRequested: () => {},
			});
		const status = () =>
			renderLatestStatusWidget(host.widgetUpdates)?.join("\n");
		jest.useFakeTimers({ now: 0 });
		try {
			const short = startTask("short");
			short.completeForeground();
			jest.advanceTimersByTime(delayMs);
			expect(status()).toBeUndefined();

			const first = startTask("first");
			jest.advanceTimersByTime(delayMs - 1);
			startTask("second");
			expect(status()).toBeUndefined();
			jest.advanceTimersByTime(1);
			expect(status()).toContain("Press Ctrl+B for background");
			first.completeForeground();
			expect(status()).toBeUndefined();
			jest.advanceTimersByTime(delayMs - 1);
			expect(status()).toContain("Press Ctrl+B for background");

			await host.emitLifecycle("session_shutdown", {
				type: "session_shutdown",
			});
			expect(status()).toBeUndefined();
		} finally {
			jest.useRealTimers();
		}
	});

	test("handles Ctrl+B manual backgrounding, ui_prompt gating, Kitty key release, status row, and callback delivery", async () => {
		let finishExec: ((result: { exitCode: number | null }) => void) | undefined;
		let observedSignal: AbortSignal | undefined;
		const fakeOps: BashOperations = {
			exec: (_cmd, _cwd, opts) => {
				observedSignal = opts.signal;
				opts.onData(Buffer.from("    partial line\n"));
				return new Promise((resolve) => {
					finishExec = resolve;
				});
			},
		};

		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {}, bashOperations: fakeOps });
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bashTool = host.tools.get("bash");
		if (bashTool === undefined) {
			throw new Error("bash tool missing");
		}

		// Idle Ctrl+B is NOT consumed so readline cursorLeft keeps working.
		expect(host.emitTerminalInput("\x02")).toBeUndefined();

		const command = `long-task ${"argument ".repeat(13)}last-argument`;
		const fgPromise = bashTool.execute(
			"call-manual",
			{ command },
			new AbortController().signal,
			undefined,
			host.ctx,
		);

		// Wait one microtask for registerForegroundTask + onData.
		await Promise.resolve();

		// The shortcut works before the status hint appears.
		expect(renderLatestStatusWidget(host.widgetUpdates)).toBeUndefined();

		// Kitty key release is ignored.
		expect(host.emitTerminalInput("\x1b[98;5:3u")).toBeUndefined();

		// Modal ui_prompt_start suppresses Ctrl+B interception.
		await host.emitLifecycle("ui_prompt_start", { type: "ui_prompt_start" });
		expect(host.emitTerminalInput("\x02")).toBeUndefined();
		await host.emitLifecycle("ui_prompt_end", { type: "ui_prompt_end" });

		// Real Ctrl+B consumes input and moves task to background!
		expect(host.emitTerminalInput("\x02")).toEqual({ consume: true });
		const bgStart = await fgPromise;
		expect(bgStart.structuredContent).toMatchObject({
			output: "    partial line\n",
			backgrounded: true,
			task_id: "bg-1",
		});
		const notice = bgStart.content[0];
		const noticeText = notice?.type === "text" ? notice.text : "";
		expect(noticeText).toMatch(MANUAL_TRANSITION_METADATA);
		expect(noticeText).not.toContain("long-task");
		expect(noticeText).toContain("partial line");
		expect(observedSignal?.aborted).toBe(false);

		// Status row now shows active background count (1 running).
		const bgStatusLines = renderLatestStatusWidget(host.widgetUpdates);
		expect(bgStatusLines?.join("\n")).toContain("1 running");

		// Finish underlying bash execution -> callback delivered and status row cleared.
		finishExec?.({ exitCode: 0 });
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(host.sentMessages).toHaveLength(1);
		expect(host.sentMessages[0]?.message).toMatchObject({
			content: expect.stringContaining("\n\n    partial line\n"),
			details: { label: command },
		});
		expect(renderLatestStatusWidget(host.widgetUpdates)).toBeUndefined();
	});

	test("buffers callbacks during compaction, aborts on Escape agent_end, and cleans up on session_shutdown", async () => {
		const pendingResolvers: Array<(res: { exitCode: number | null }) => void> =
			[];
		const abortedSignals: AbortSignal[] = [];
		const fakeOps: BashOperations = {
			exec: (_cmd, _cwd, opts) => {
				if (opts.signal !== undefined) {
					abortedSignals.push(opts.signal);
				}
				return new Promise((resolve) => {
					pendingResolvers.push(resolve);
				});
			},
		};

		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {}, bashOperations: fakeOps });
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bashTool = host.tools.get("bash");
		if (bashTool === undefined) {
			throw new Error("bash tool missing");
		}

		// Launch task 1 in background and buffer completion across compaction.
		await bashTool.execute(
			"c1",
			{ command: "cmd-1", background: true },
			undefined,
			undefined,
			host.ctx,
		);
		await host.emitLifecycle("session_before_compact", {
			type: "session_before_compact",
		});
		pendingResolvers[0]?.({ exitCode: 0 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(host.sentMessages).toHaveLength(0);

		await host.emitLifecycle("session_compact", { type: "session_compact" });
		expect(host.sentMessages).toHaveLength(1);

		// Launch task 2 in background and trigger aborted agent_end (Escape).
		await bashTool.execute(
			"c2",
			{ command: "cmd-2", background: true },
			undefined,
			undefined,
			host.ctx,
		);
		await host.emitLifecycle("agent_end", createAgentEndEvent("aborted"));
		expect(abortedSignals[1]?.aborted).toBe(true);
		pendingResolvers[1]?.({ exitCode: 130 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Suppressed callback!
		expect(host.sentMessages).toHaveLength(1);

		// Launch task 3 and trigger session_shutdown -> disposes UI bindings & aborts task 3.
		await bashTool.execute(
			"c3",
			{ command: "cmd-3", background: true },
			undefined,
			undefined,
			host.ctx,
		);
		expect(host.terminalListeners.size).toBe(1);
		await host.emitLifecycle("session_shutdown", { type: "session_shutdown" });
		expect(host.terminalListeners.size).toBe(0);
		expect(abortedSignals[2]?.aborted).toBe(true);
		expect(renderLatestStatusWidget(host.widgetUpdates)).toBeUndefined();
	});

	test("fails closed on invalid config with warning and disables backgrounding in child processes", async () => {
		writeSuiteConfig({ waitTimeoutSeconds: -5 });
		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {} });
		await host.emitLifecycle("session_start", { type: "session_start" });

		expect(host.notifications.length).toBeGreaterThanOrEqual(1);
		expect(host.notifications[0]?.type).toBe("warning");
		expect(host.terminalListeners.size).toBe(0);

		const bashTool = host.tools.get("bash");
		const partialRes = bashTool?.renderResult?.(
			{ content: [{ type: "text", text: "hi" }], details: undefined },
			{ expanded: false, isPartial: true },
			createTheme(),
			{
				...createToolRenderContext({
					args: { command: "echo hi" },
					expanded: false,
					isError: false,
				}),
				isPartial: true,
			},
		);
		expect(
			stripVTControlCharacters(partialRes?.render(80).join("\n") ?? ""),
		).not.toContain("press ctrl+b for background");

		// Child process disables backgrounding, shortcuts, status row, and bash override even with valid config.
		writeSuiteConfig({ enabled: true, shortcut: "ctrl+g" });
		const childHost = createFakeExtensionHost();
		backgroundTools(childHost.pi, {
			env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
		});
		await childHost.emitLifecycle("session_start", { type: "session_start" });
		expect(childHost.terminalListeners.size).toBe(0);
		expect(getBackgroundTaskCoordinator(childHost.pi)).toBeUndefined();
		expect(childHost.tools.has("bash")).toBe(false);
	});

	test("renders background-task-result custom messages in compact and expanded views and returns undefined for malformed details", () => {
		const theme = createTheme();
		const renderOptions = {
			expanded: false,
			outputPad: 1,
			keyText: () => "ctrl+o",
			keyHint: (_id: string, desc: string) => `ctrl+o ${desc}`,
		};

		// Malformed details fall back to undefined.
		expect(
			renderBackgroundTaskResult(
				{
					role: "custom",
					customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
					content: "x",
					display: true,
					details: { wrong: true },
					timestamp: 1,
				},
				renderOptions,
				theme,
			),
		).toBeUndefined();

		const details: BackgroundTaskResultDetails = {
			taskId: "bg-7",
			toolName: "bash",
			label: `npm test ${"界".repeat(50)} END`,
			status: "completed",
			durationMs: 1250,
			summary: `${"x".repeat(4000)}\nline6`,
		};
		const message = {
			role: "custom" as const,
			customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			content: "line1\nline2\nline3\nline4\nline5\nline6",
			display: true,
			details,
			timestamp: 1,
		};

		const compact = renderBackgroundTaskResult(message, renderOptions, theme);
		const compactLines = compact?.render(100) ?? [];
		const compactText = stripVTControlCharacters(compactLines.join("\n"));
		// Two padding rows, header, four body rows and the expansion hint.
		expect(compactLines).toHaveLength(8);
		expect(stripVTControlCharacters(compactLines[0] ?? "").trim()).toBe("");
		expect(stripVTControlCharacters(compactLines.at(-1) ?? "").trim()).toBe("");
		const header = stripVTControlCharacters(compactLines[1] ?? "").trim();
		expect(header.endsWith("界…")).toBe(true);
		// At most one cell can remain before a double-width character.
		const availableWidth = 100 - 2 * renderOptions.outputPad;
		expect(visibleWidth(header)).toBeGreaterThanOrEqual(availableWidth - 1);
		expect(visibleWidth(header)).toBeLessThanOrEqual(availableWidth);
		expect(stripVTControlCharacters(compact?.render(180)[1] ?? "")).toContain(
			details.label,
		);
		expect(compactText).toContain("bg-7");
		expect(compactText).toContain("bash");
		expect(compactText).toContain("to expand");
		expect(compactText).not.toContain("line6");

		const expanded = renderBackgroundTaskResult(
			message,
			{ ...renderOptions, expanded: true },
			theme,
		);
		const expandedText = stripVTControlCharacters(
			expanded?.render(100).join("\n") ?? "",
		);
		expect(expandedText).toContain("END");
		expect(expandedText).toContain("line6");

		const failedComp = renderBackgroundTaskResult(
			{
				...message,
				details: {
					taskId: "bg-8",
					toolName: "bash",
					label: "bad cmd",
					status: "failed",
					durationMs: 500,
					error: "exit 1",
				},
			},
			{ ...renderOptions, expanded: true },
			theme,
		);
		const failedText = stripVTControlCharacters(
			failedComp?.render(100).join("\n") ?? "",
		);
		expect(failedText).toContain("bg-8");
		expect(failedText).toContain("exit 1");

		const shortSummaryExpanded = renderBackgroundTaskResult(
			{
				role: "custom",
				customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				content:
					"Background subagent_query #7 completed:\nFull detailed answer",
				display: true,
				details: {
					taskId: "bg-9",
					toolName: "subagent_query",
					label: "#7: check",
					status: "completed",
					durationMs: 300,
					summary: "Query #7 completed",
				},
				timestamp: 2,
			},
			{ ...renderOptions, expanded: true },
			theme,
		);
		const shortSummaryExpandedText = stripVTControlCharacters(
			shortSummaryExpanded?.render(100).join("\n") ?? "",
		);
		expect(shortSummaryExpandedText).toContain("Full detailed answer");
	});

	test("ignores stale async session_start continuation after immediate session_shutdown or overlapping session_start", async () => {
		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {} });

		// Unawaited session_start followed immediately by session_shutdown before config load resolves.
		const startPromise = host.emitLifecycle("session_start", {
			type: "session_start",
		});
		await host.emitLifecycle("session_shutdown", {
			type: "session_shutdown",
		});
		await startPromise;

		expect(host.terminalListeners.size).toBe(0);
		expect(renderLatestStatusWidget(host.widgetUpdates)).toBeUndefined();
		expect(getBackgroundTaskCoordinator(host.pi)).toBeUndefined();

		// Overlapping session_start calls only attach one set of UI bindings.
		const firstStart = host.emitLifecycle("session_start", {
			type: "session_start",
		});
		const secondStart = host.emitLifecycle("session_start", {
			type: "session_start",
		});
		await Promise.all([firstStart, secondStart]);

		expect(host.terminalListeners.size).toBe(1);
		expect(getBackgroundTaskCoordinator(host.pi)).toBeDefined();
	});

	test("suppresses active task callbacks settled during async config read on direct session_start without session_shutdown", async () => {
		let resolveCommand!: (result: { exitCode: number | null }) => void;
		let abortedDuringStart = false;
		const bashOperations: BashOperations = {
			exec: (_command, _cwd, execOptions) =>
				new Promise<{ exitCode: number | null }>((resolve) => {
					resolveCommand = resolve;
					execOptions.signal?.addEventListener(
						"abort",
						() => {
							abortedDuringStart = true;
							resolve({ exitCode: null });
						},
						{ once: true },
					);
				}),
		};
		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {}, bashOperations });
		await host.emitLifecycle("session_start", { type: "session_start" });

		const bashTool = host.tools.get("bash");
		if (bashTool === undefined) {
			throw new Error("bash tool missing");
		}
		await bashTool.execute(
			"bg-direct-restart-1",
			{ command: "sleep 30", background: true },
			undefined,
			undefined,
			host.ctx,
		);
		expect(
			getBackgroundTaskCoordinator(host.pi)?.getActiveBackgroundCount(),
		).toBe(1);

		// Emit a second session_start directly (without session_shutdown) and settle the task
		// immediately on the first tick while readBackgroundTasksConfig() is still awaiting disk I/O.
		const startPromise = host.emitLifecycle("session_start", {
			type: "session_start",
		});
		resolveCommand({ exitCode: 0 });
		await startPromise;
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(abortedDuringStart).toBe(true);
		expect(host.sentMessages).toHaveLength(0);
	});

	test("bash renderCall and renderResult tolerate undefined context without throwing", async () => {
		const host = createFakeExtensionHost();
		backgroundTools(host.pi, { env: {} });
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bashTool = host.tools.get("bash");
		if (bashTool === undefined) {
			throw new Error("bash tool missing");
		}
		const theme = createTheme();

		expect(() => {
			const callComp = bashTool.renderCall?.(
				{ command: "echo hi", background: true },
				theme,
				undefined as never,
			);
			expect(callComp).toBeDefined();
			expect(
				stripVTControlCharacters(callComp?.render(80).join("\n") ?? ""),
			).toContain("[background]");
		}).not.toThrow();

		expect(() => {
			const resultComp = bashTool.renderResult?.(
				{ content: [{ type: "text", text: "ok" }], details: undefined },
				{ expanded: false, isPartial: false },
				theme,
				undefined as never,
			);
			expect(resultComp).toBeDefined();
			expect(
				stripVTControlCharacters(resultComp?.render(80).join("\n") ?? ""),
			).toContain("ok");
		}).not.toThrow();
	});

	test("registers background_tasks tool and /tasks command in root sessions to list and stop background tasks and subagents, while omitting them in child processes", async () => {
		const childHost = createFakeExtensionHost();
		backgroundTools(childHost.pi, {
			env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
		});
		expect(childHost.tools.has("background_tasks")).toBe(false);
		expect(childHost.commands.has("tasks")).toBe(false);

		let selectChoice: ((items: string[]) => string | undefined) | undefined;
		const abortedSubagents: Array<{ sessionId?: number; all?: boolean }> = [];
		let activeSubagents = [
			{
				sessionId: 3,
				agentId: "SubAgentCoder",
				taskName: "Review changes",
				startedAtMs: Date.now() - 2_000,
			},
		];

		let cmd1SignalAborted = false;
		const host = createFakeExtensionHost({
			onSelect: async (_title, items) => selectChoice?.(items),
		});
		host.pi.events.on(RUN_SUBAGENT_LIST_CHANNEL, (data: unknown) => {
			if (typeof data === "object" && data !== null && "sessions" in data) {
				for (const sub of activeSubagents) {
					(data as { sessions: unknown[] }).sessions.push(sub);
				}
			}
		});
		host.pi.events.on(RUN_SUBAGENT_ABORT_CHANNEL, (data: unknown) => {
			if (typeof data === "object" && data !== null && "promise" in data) {
				const slot = data as {
					sessionId?: number;
					all?: boolean;
					promise: Promise<unknown>;
				};
				abortedSubagents.push({
					...(slot.sessionId === undefined
						? {}
						: { sessionId: slot.sessionId }),
					...(slot.all === undefined ? {} : { all: slot.all }),
				});
				if (slot.all) {
					const ids = activeSubagents.map((s) => s.sessionId);
					activeSubagents = [];
					slot.promise = Promise.resolve({
						kind: ids.length > 0 ? "stopped" : "not_found",
						stoppedSessionIds: ids,
					});
				} else if (slot.sessionId === 3 && activeSubagents.length > 0) {
					activeSubagents = [];
					slot.promise = Promise.resolve({
						kind: "stopped",
						stoppedSessionIds: [3],
					});
				} else {
					slot.promise = Promise.resolve({
						kind: "not_found",
						stoppedSessionIds: [],
					});
				}
			}
		});

		backgroundTools(host.pi, {
			env: {},
			bashOperations: {
				exec: (_cmd, _cwd, opts) =>
					new Promise((res) => {
						opts.signal?.addEventListener(
							"abort",
							() => {
								cmd1SignalAborted = true;
								res({ exitCode: null });
							},
							{ once: true },
						);
					}),
			},
		});
		await host.emitLifecycle("session_start", { type: "session_start" });

		const bashTool = host.tools.get("bash");
		const tasksTool = host.tools.get("background_tasks");
		const tasksCommand = host.commands.get("tasks");
		if (
			bashTool === undefined ||
			tasksTool === undefined ||
			tasksCommand === undefined
		) {
			throw new Error("expected bash, background_tasks, and /tasks");
		}

		// Start a background bash command.
		await bashTool.execute(
			"bg-tool-1",
			{ command: "sleep 60", background: true },
			undefined,
			undefined,
			host.ctx,
		);

		// List both running task and active subagent via background_tasks tool.
		const listRes = await tasksTool.execute(
			"list-1",
			{ action: "list" },
			undefined,
			undefined,
			host.ctx,
		);
		const listText = (listRes.content[0] as { text: string }).text;
		expect(listText).toContain("bg-1");
		expect(listText).toContain("#3");

		for (const target of [
			{ task_id: "bg-1", all: true },
			{ session_id: 3, all: true },
			{ task_id: "bg-1", session_id: 3 },
			{ task_id: "bg-1", session_id: 3, all: true },
			{},
		]) {
			const result = await tasksTool.execute(
				"ambiguous-stop",
				{ action: "stop", ...target },
				undefined,
				undefined,
				host.ctx,
			);
			expect(result.isError).toBe(true);
			expect(cmd1SignalAborted).toBe(false);
			expect(abortedSubagents).toEqual([]);
		}

		// Stop the background bash task via background_tasks tool.
		const stopTaskRes = await tasksTool.execute(
			"stop-1",
			{ action: "stop", task_id: "bg-1" },
			undefined,
			undefined,
			host.ctx,
		);
		expect((stopTaskRes.content[0] as { text: string }).text).toContain("bg-1");
		expect(cmd1SignalAborted).toBe(true);
		expect(host.sentMessages).toHaveLength(0);

		// Stop missing task returns isError.
		const missingRes = await tasksTool.execute(
			"stop-missing",
			{ action: "stop", task_id: "bg-999" },
			undefined,
			undefined,
			host.ctx,
		);
		expect(missingRes.isError).toBe(true);

		// Stop remaining subagent via /tasks command UI select.
		selectChoice = (items) => items.find((item) => item.includes("#3"));
		await tasksCommand.handler("", host.ctx as unknown as ExtensionContext);
		expect(abortedSubagents).toEqual([{ sessionId: 3 }]);
		expect(host.notifications.at(-1)?.message).toContain("#3");

		// Empty /tasks notifies user.
		await tasksCommand.handler("", host.ctx as unknown as ExtensionContext);
		expect(host.notifications.at(-1)?.message).toContain("No active");
	});

	test("background_tasks stop all=true stops background tasks without cancelling active foreground calls", async () => {
		const host = createFakeExtensionHost({ hasUI: true });
		let fgAborted = false;
		let bgAborted = false;
		let resolveFg!: (res: { exitCode: number }) => void;

		backgroundTools(host.pi, {
			env: {},
			bashOperations: {
				exec: async (cmd, _cwd, opts) => {
					if (cmd === "fg-slow") {
						opts.onData(Buffer.from("fg running\n"));
						return new Promise<{ exitCode: number }>((resolve) => {
							resolveFg = resolve;
							opts.signal?.addEventListener(
								"abort",
								() => {
									fgAborted = true;
									resolve({ exitCode: 1 });
								},
								{ once: true },
							);
						});
					}
					return new Promise<{ exitCode: number | null }>((resolve) => {
						opts.signal?.addEventListener(
							"abort",
							() => {
								bgAborted = true;
								resolve({ exitCode: null });
							},
							{ once: true },
						);
					});
				},
			},
		});
		await host.emitLifecycle("session_start", { type: "session_start" });

		const bashTool = host.tools.get("bash");
		const tasksTool = host.tools.get("background_tasks");
		if (bashTool === undefined || tasksTool === undefined) {
			throw new Error("expected bash and background_tasks tools");
		}

		await bashTool.execute(
			"bg-call",
			{ command: "bg-slow", background: true },
			undefined,
			undefined,
			host.ctx,
		);
		const fgPromise = bashTool.execute(
			"fg-call",
			{ command: "fg-slow" },
			undefined,
			undefined,
			host.ctx,
		);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const stopAllRes = await tasksTool.execute(
			"stop-all-call",
			{ action: "stop", all: true },
			undefined,
			undefined,
			host.ctx,
		);
		expect(bgAborted).toBe(true);
		expect(fgAborted).toBe(false);
		expect((stopAllRes.details as { stoppedTasks?: number }).stoppedTasks).toBe(
			1,
		);

		resolveFg({ exitCode: 0 });
		const fgRes = await fgPromise;
		expect(fgRes.isError).toBeUndefined();
	});

	for (const child of [false, true]) {
		const env = child ? { [CHILD_AGENT_PROCESS_ENV]: "1" } : {};
		const mode = child ? "marked child" : "root";

		test(`${mode} RPC exposes only explicit background execution and admits only the live run`, async () => {
			// RPC shell overlap is explicit, never timed detachment or stale admission.
			// Arrange
			const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
			const shell = jest.fn(async () => ({ exitCode: 0 }));
			backgroundTools(host.pi, { env, bashOperations: { exec: shell } });
			await host.emitLifecycle("session_start", { type: "session_start" });
			const bash = host.tools.get("bash");
			if (!bash) {
				throw new Error("Bash is missing");
			}
			const { signal } = new AbortController();
			const run = (params: Record<string, unknown>, contextSignal = signal) =>
				bash.execute("call", params, signal, undefined, {
					...host.ctx,
					signal: contextSignal,
				});

			// Act and assert: a caller signal alone is not evidence of an active run.
			await expect(
				run({ command: "check", background: true }),
			).rejects.toThrow();
			await host.emitLifecycle(
				"agent_start",
				{ type: "agent_start" },
				{ signal },
			);
			await expect(
				run(
					{ command: "check", background: true },
					new AbortController().signal,
				),
			).rejects.toThrow();
			await expect(
				run({ command: "check", wait_seconds: 0 }),
			).rejects.toThrow();
			expect(shell).not.toHaveBeenCalled();
			expect(bash.parameters).toHaveProperty("properties.background");
			expect(bash.parameters).not.toHaveProperty("properties.wait_seconds");
			expect(host.pi.getActiveTools()).not.toContain("background_tasks");
			await host.emitLifecycle("session_shutdown", {
				type: "session_shutdown",
			});
			expect(host.widgetUpdates).toEqual([]);
		});

		for (const [label, config] of [
			["global", { enabled: false }],
			["per-tool", { tools: { bash: { enabled: false } } }],
		] as const) {
			test(`${mode} RPC honors ${label} background disablement without disabling foreground bash`, async () => {
				// Disabled backgrounding cannot spawn, while foreground calls retain the native timeout.
				// Arrange
				writeSuiteConfig(config);
				const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
				const shell = jest.fn<BashOperations["exec"]>(async () => ({
					exitCode: 0,
				}));
				backgroundTools(host.pi, { env, bashOperations: { exec: shell } });
				await host.emitLifecycle("session_start", { type: "session_start" });
				const { signal } = new AbortController();
				await host.emitLifecycle(
					"agent_start",
					{ type: "agent_start" },
					{ signal },
				);
				const bash = host.tools.get("bash");
				if (!bash) {
					throw new Error("Bash is missing");
				}
				const ctx = { ...host.ctx, signal };

				// Act
				await expect(
					bash.execute(
						"bg",
						{ command: "check", background: true },
						signal,
						undefined,
						ctx,
					),
				).rejects.toThrow();
				await bash.execute(
					"fg",
					{ command: "check", timeout: 1 },
					signal,
					undefined,
					ctx,
				);

				// Assert
				expect(bash.parameters).not.toHaveProperty("properties.background");
				expect(shell).toHaveBeenCalledTimes(1);
				expect(shell.mock.calls[0]?.[2].timeout).toBe(1);
			});
		}
	}

	test.each([
		{ enabled: true },
		{ enabled: false },
	])("marked child RPC preserves non-builtin bash (background enabled: $enabled)", async ({
		enabled,
	}) => {
		// A provider's foreground shell must remain the execution boundary regardless of settings.
		// Arrange
		writeSuiteConfig({ tools: { bash: { enabled } } });
		const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
		const localShell = jest.fn(async () => ({ exitCode: 0 }));
		backgroundTools(host.pi, {
			env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
			bashOperations: { exec: localShell },
		});
		const guestBash: ToolDefinition = {
			...(createBashToolDefinition(host.ctx.cwd) as ToolDefinition),
			async execute() {
				return {
					content: [{ type: "text", text: "guest result" }],
					details: undefined,
				};
			},
		};
		host.pi.registerTool(guestBash);

		// Act
		await host.emitLifecycle("session_start", { type: "session_start" });
		const result = await host.tools
			.get("bash")
			?.execute("fg", { command: "check" }, undefined, undefined, host.ctx);

		// Assert
		expect(result?.content).toEqual([{ type: "text", text: "guest result" }]);
		expect(localShell).not.toHaveBeenCalled();
	});

	test("marked child RPC refreshes its previous bash registration on session start", async () => {
		// A previously admitted native shell can gain background execution after a config change.
		// Arrange
		writeSuiteConfig({ tools: { bash: { enabled: false } } });
		const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
		backgroundTools(host.pi, {
			env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
			bashOperations: { exec: async () => ({ exitCode: 0 }) },
		});
		await host.emitLifecycle("session_start", { type: "session_start" });
		const disabledBash = host.tools.get("bash");
		writeSuiteConfig({ tools: { bash: { enabled: true } } });

		// Act
		await host.emitLifecycle("session_start", { type: "session_start" });
		const { signal } = new AbortController();
		await host.emitLifecycle(
			"agent_start",
			{ type: "agent_start" },
			{ signal },
		);
		const result = await host.tools
			.get("bash")
			?.execute(
				"bg",
				{ command: "check", background: true },
				signal,
				undefined,
				{ ...host.ctx, signal },
			);

		// Assert
		expect(disabledBash?.parameters).not.toHaveProperty(
			"properties.background",
		);
		expect(result?.structuredContent).toMatchObject({
			backgrounded: true,
			task_id: expect.any(String),
		});
		await host.emitLifecycle("session_shutdown", { type: "session_shutdown" });
	});

	test("marked child RPC does not register bash when Pi does not offer it", async () => {
		// The child override cannot create new shell availability.
		// Arrange
		const host = createFakeExtensionHost({ mode: "rpc" });
		backgroundTools(host.pi, { env: { [CHILD_AGENT_PROCESS_ENV]: "1" } });

		// Act
		await host.emitLifecycle("session_start", { type: "session_start" });

		// Assert
		expect(host.tools.has("bash")).toBe(false);
	});

	test("managed RPC background Bash shares first-ready scheduling with another source", async () => {
		// Arrange: keep a shell running while a delegated result becomes ready.
		const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
		const coordinator = getOrCreateRpcBackgroundCoordinator(host.pi);
		coordinator.selectManagedPolicy();
		const shell = Promise.withResolvers<{ exitCode: number }>();
		backgroundTools(host.pi, {
			env: {},
			bashOperations: { exec: () => shell.promise },
		});
		await host.emitLifecycle("session_start", { type: "session_start" });
		const { signal } = new AbortController();
		const ctx = { ...host.ctx, signal };
		await host.emitLifecycle("agent_start", { type: "agent_start" }, ctx);
		await host.tools
			.get("bash")
			?.execute(
				"bg",
				{ command: "check", background: true },
				signal,
				undefined,
				ctx,
			);
		const subagent = coordinator.attach("subagent").open("id", {});
		expect(subagent).toBeDefined();
		const delegated = {
			type: "custom_message",
			customType: "test-delegation",
			content: "result",
			display: true,
		} as const;
		try {
			// Act: record whether low-level end can finish before the shell does.
			let ended = false;
			const end = host
				.emitLifecycle("agent_end", createAgentEndEvent("stop"), ctx)
				.then(() => {
					ended = true;
				});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			const boundary = host.emitLifecycle(
				"agent_before_settle",
				{ outcome: "completed", entries: [], continue: false },
				ctx,
			);
			subagent?.publish(delegated);
			// Assert
			expect(await boundary).toEqual({ entries: [delegated], continue: true });
			expect(ended).toBe(true);
			await end;
		} finally {
			shell.resolve({ exitCode: 0 });
			await host.emitLifecycle("session_shutdown", {
				type: "session_shutdown",
			});
		}
	});

	test("RPC abort cancels the live shell before the join and drops pending results", async () => {
		// SCN.03: abort during a model turn with one finished and one outstanding shell.
		// Arrange
		const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
		const shellAborted = jest.fn();
		backgroundTools(host.pi, {
			env: {},
			bashOperations: {
				exec: async (command, _cwd, { signal }) => {
					if (command !== "slow") {
						return { exitCode: 0 };
					}
					return new Promise<{ exitCode: number }>((_resolve, reject) => {
						signal?.addEventListener(
							"abort",
							() => {
								shellAborted();
								reject(new Error("aborted"));
							},
							{ once: true },
						);
					});
				},
			},
		});
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bash = host.tools.get("bash");
		if (!bash) {
			throw new Error("Bash is missing");
		}
		const run = new AbortController();
		const { signal } = run;
		await host.emitLifecycle(
			"agent_start",
			{ type: "agent_start" },
			{ signal },
		);
		for (const command of ["fast", "slow"]) {
			await bash.execute(
				command,
				{ command, background: true },
				signal,
				undefined,
				{ ...host.ctx, signal },
			);
		}
		await Bun.sleep(0);
		expect(shellAborted).not.toHaveBeenCalled();

		// Act
		run.abort();
		const abortedBeforeJoin = shellAborted.mock.calls.length;
		await host.emitLifecycle("agent_end", createAgentEndEvent("aborted"), {
			signal,
		});
		await host.emitLifecycle("agent_settled", {
			type: "agent_settled",
			aborted: true,
		});
		const next = { signal: new AbortController().signal };
		await host.emitLifecycle("agent_start", { type: "agent_start" }, next);
		await host.emitLifecycle("agent_end", createAgentEndEvent("stop"), next);
		const subsequent = await host.emitLifecycle("agent_before_settle", {
			outcome: "completed",
			entries: [],
		});

		// Assert
		expect(abortedBeforeJoin).toBe(1);
		expect(subsequent).toBeUndefined();
		expect(host.sentMessages).toEqual([]);
	});

	test.each([
		"timeout",
		"nonzero exit",
	])("RPC delivers a %s outcome at a tool-bearing turn after prior entries", async (failure) => {
		// A failed shell is durable data and needs no wakeup or duplicate delivery.
		// Arrange
		const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
		const observedTimeouts: (number | undefined)[] = [];
		backgroundTools(host.pi, {
			env: {},
			bashOperations: {
				exec: async (_cmd, _cwd, options) => {
					observedTimeouts.push(options.timeout);
					options.onData(Buffer.from("partial result"));
					if (failure === "timeout") {
						throw new Error(`timeout:${options.timeout}`);
					}
					return { exitCode: 7 };
				},
			},
		});
		await host.emitLifecycle("session_start", { type: "session_start" });
		const { signal } = new AbortController();
		await host.emitLifecycle(
			"agent_start",
			{ type: "agent_start" },
			{ signal },
		);
		const bash = host.tools.get("bash");
		if (!bash) {
			throw new Error("Bash is missing");
		}
		const prior: CustomEntryDraft = { type: "custom", customType: "prior" };

		const params = { command: "check", timeout: 1 };
		const ctx = { ...host.ctx, signal };
		const foreground = await bash
			.execute("fg", params, signal, undefined, ctx)
			.catch((error: unknown) => {
				if (!(error instanceof Error)) {
					throw error;
				}
				return error;
			});
		const nativeOutput =
			foreground instanceof Error
				? foreground.message
				: (foreground.content.find((part) => part.type === "text")?.text ?? "");

		// Act
		const launch = await bash.execute(
			"bg",
			{ ...params, background: true },
			signal,
			undefined,
			ctx,
		);
		await Bun.sleep(0);
		const result = (await host.emitLifecycle(
			"turn_end",
			{ outcome: "completed", toolResults: [{}], entries: [prior] },
			{ signal },
		)) as BoundaryResult | undefined;
		await host.emitLifecycle("agent_end", createAgentEndEvent("stop"), {
			signal,
		});
		const final = await host.emitLifecycle("agent_before_settle", {
			outcome: "completed",
			entries: [],
		});

		// Assert
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(2);
		expect(result?.entries?.[0]).toEqual(prior);
		const draft = result?.entries?.[1];
		const launchData = launch.structuredContent as { task_id: string };
		expect(typeof launchData.task_id).toBe("string");
		expect(draft).toMatchObject({
			type: "custom_message",
			customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			display: true,
			details: {
				taskId: launchData.task_id,
				toolName: "bash",
				label: params.command,
				status: "failed",
				durationMs: expect.any(Number),
				summary: nativeOutput,
				error: nativeOutput,
			},
		});
		if (draft?.type !== "custom_message") {
			throw new Error("Missing result draft");
		}
		if (failure === "timeout") {
			expect(foreground).toBeInstanceOf(Error);
		} else {
			expect(foreground).toMatchObject({
				isError: true,
				structuredContent: { exit_code: 7 },
			});
		}
		expect(nativeOutput).toContain("partial result");
		expect(draft.content).toContain(nativeOutput);
		expect(observedTimeouts).toEqual([1, 1]);
		expect(final).toBeUndefined();
		expect(host.sentMessages).toEqual([]);
	});

	test.each([
		[false],
		[true],
	])("RPC respects Pi's model recovery decision (recovers: %s)", async (recovers) => {
		// An unrecovered model error cannot trigger a new attempt; native recovery can deliver the pending batch.
		// Arrange
		const host = createFakeExtensionHost({ mode: "rpc", nativeBash: true });
		backgroundTools(host.pi, {
			env: {},
			bashOperations: { exec: async () => ({ exitCode: 0 }) },
		});
		await host.emitLifecycle("session_start", { type: "session_start" });
		const bash = host.tools.get("bash");
		if (!bash) {
			throw new Error("Bash is missing");
		}
		const { signal } = new AbortController();
		await host.emitLifecycle(
			"agent_start",
			{ type: "agent_start" },
			{ signal },
		);
		await bash.execute(
			"check",
			{ command: "check", background: true },
			signal,
			undefined,
			{ ...host.ctx, signal },
		);

		// Act
		await host.emitLifecycle("agent_end", createAgentEndEvent("error"), {
			signal,
		});
		if (recovers) {
			const recovery = new AbortController();
			await host.emitLifecycle(
				"agent_start",
				{ type: "agent_start" },
				{ signal: recovery.signal },
			);
			await host.emitLifecycle("agent_end", createAgentEndEvent("stop"), {
				signal: recovery.signal,
			});
		}
		const boundary = (await host.emitLifecycle("agent_before_settle", {
			outcome: recovers ? "completed" : "error",
			entries: [],
		})) as BoundaryResult | undefined;
		await host.emitLifecycle("agent_settled", {
			type: "agent_settled",
			aborted: false,
		});
		const next = new AbortController();
		await host.emitLifecycle(
			"agent_start",
			{ type: "agent_start" },
			{ signal: next.signal },
		);
		await host.emitLifecycle("agent_end", createAgentEndEvent("stop"), {
			signal: next.signal,
		});
		const subsequent = await host.emitLifecycle("agent_before_settle", {
			outcome: "completed",
			entries: [],
		});

		// Assert
		if (recovers) {
			expect(boundary?.continue).toBe(true);
			expect(boundary?.entries).toHaveLength(1);
		} else {
			expect(boundary).toBeUndefined();
		}
		expect(subsequent).toBeUndefined();
		expect(host.sentMessages).toEqual([]);
	});
});
