import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	createEventBus,
	keyHint,
	keyText,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { adaptPromptHandler } from "../../../test/support/prompt-handlers";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition.ts";
import { AGENT_SUITE_DIR_ENV } from "../../shared/agent-suite-storage.ts";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
} from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import { CHILD_AGENT_PROCESS_ENV } from "../../shared/child-agent-environment.ts";
import { getToolsetRuntime } from "../../shared/toolsets/runtime.ts";
import { createToolPresentationRegistry } from "../run-subagent/tool-rendering.ts";
import type { McpClientManager } from "./client-manager.ts";
import type { McpServerConfig } from "./config.ts";
import mcpWrapper from "./index.ts";
import {
	computeMcpServerConfigHash,
	loadMcpWrapperCache,
	saveMcpWrapperCache,
} from "./metadata-cache.ts";

const FILES_READ_TOOL_NAME = "files_read";
const TOOL_CONTEXT = {
	...({} as ExtensionContext),
	hasUI: true,
	mode: "tui",
	tools: [],
	async executeTool() {
		throw new Error("Unexpected nested tool call");
	},
} satisfies ExtensionToolContext;
const previousSuiteDir = process.env[AGENT_SUITE_DIR_ENV];
const THEME = {
	bold: (value: string) => value,
	fg: (_name: string, value: string) => value,
};
type RenderResultContext = Parameters<
	NonNullable<ToolDefinition["renderResult"]>
>[3];
const RESULT_RENDER_CONTEXT: RenderResultContext = {
	keyHint,
	keyText,
	args: {},
	toolCallId: "call-1",
	invalidate(): void {},
	lastComponent: undefined,
	state: undefined,
	cwd: "/tmp",
	executionStarted: true,
	argsComplete: true,
	isPartial: false,
	expanded: false,
	showImages: false,
	durationMs: undefined,
	outputPad: 1,
	isError: false,
};

interface RegisteredHandler {
	readonly eventName: string;
	readonly handler: (
		event: unknown,
		ctx: ExtensionContext,
	) => Promise<unknown> | unknown;
}

interface NotificationRecord {
	readonly message: string;
	readonly type: "info" | "warning" | "error" | undefined;
}

interface ExtensionApiFake extends ExtensionAPI {
	readonly activeToolHistory: string[][];
	readonly messages: Array<{
		readonly customType: string;
		readonly content: Parameters<ExtensionAPI["sendMessage"]>[0]["content"];
		readonly display: boolean;
		readonly details: unknown;
	}>;
	readonly messageOptions: Parameters<ExtensionAPI["sendMessage"]>[1][];
	readonly commands: Array<
		Omit<RegisteredCommand, "name" | "sourceInfo"> & { readonly name: string }
	>;
	readonly handlers: RegisteredHandler[];
	readonly tools: ToolDefinition[];
}

function deferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
} {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

function managerWithCleanup<
	T extends Pick<McpClientManager, "discoverServers" | "callTool">,
>(
	manager: T & Partial<Pick<McpClientManager, "closeAll">>,
): T & Pick<McpClientManager, "closeAll"> {
	return {
		...manager,
		closeAll: manager.closeAll ?? (async () => {}),
	};
}

function createExtensionApiFake(
	events: ExtensionAPI["events"] = createEventBus(),
): ExtensionApiFake {
	const commands: Array<
		Omit<RegisteredCommand, "name" | "sourceInfo"> & { readonly name: string }
	> = [];
	const handlers: RegisteredHandler[] = [];
	const tools: ToolDefinition[] = [];
	const activeToolHistory: string[][] = [];
	const messages: ExtensionApiFake["messages"] = [];
	const messageOptions: ExtensionApiFake["messageOptions"] = [];
	let activeTools: readonly string[] = [];

	return {
		activeToolHistory,
		messages,
		messageOptions,
		commands,
		handlers,
		tools,
		events,
		on(eventName: string, handler: RegisteredHandler["handler"]): void {
			handlers.push({
				eventName,
				handler: adaptPromptHandler(eventName, handler) as typeof handler,
			});
		},
		registerTool(tool: ToolDefinition): void {
			const idx = tools.findIndex((t) => t.name === tool.name);
			if (idx >= 0) {
				tools[idx] = tool;
			} else {
				tools.push(tool);
			}
		},
		registerCommand(
			name: string,
			options: Omit<RegisteredCommand, "name" | "sourceInfo">,
		): void {
			commands.push({ name, ...options });
		},
		registerShortcut(): void {},
		registerFlag(): void {},
		getFlag(): undefined {
			return undefined;
		},
		registerCompletionProvider(): void {},
		registerResourceProvider(): void {},
		registerCustomProvider(): void {},
		getAllTools() {
			return [...tools];
		},
		getActiveTools() {
			return activeTools;
		},
		setActiveTools(toolNames: readonly string[]): void {
			activeTools = [...toolNames];
			activeToolHistory.push([...toolNames]);
		},
		getModel(): undefined {
			return undefined;
		},
		setModel(): void {},
		getThinkingLevel(): undefined {
			return undefined;
		},
		setThinkingLevel(): void {},
		sendMessage(
			message: Parameters<ExtensionAPI["sendMessage"]>[0],
			options?: Parameters<ExtensionAPI["sendMessage"]>[1],
		): void {
			messages.push({
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			});
			messageOptions.push(options);
		},
		appendEntry(): void {},
		getSessionHistory() {
			return [];
		},
		getSessionTree() {
			return undefined;
		},
		getActiveBranch() {
			return [];
		},
	} as unknown as ExtensionApiFake;
}

async function runSessionStart(
	pi: ExtensionApiFake,
	notifications: NotificationRecord[] = [],
	statuses: Array<{ readonly key: string; readonly text: string }> = [],
	sessionManager: SessionManager = SessionManager.inMemory(),
): Promise<void> {
	const sessionStarts = pi.handlers.filter(
		(handler) => handler.eventName === "session_start",
	);
	expect(sessionStarts.length).toBeGreaterThan(0);
	for (const sessionStart of sessionStarts) {
		await sessionStart.handler({ type: "session_start", reason: "startup" }, {
			hasUI: true,
			mode: "tui",
			sessionManager,
			ui: {
				notify(message: string, type?: "info" | "warning" | "error"): void {
					notifications.push({ message, type });
				},
				setStatus(key: string, text: string): void {
					statuses.push({ key, text });
				},
			},
		} as unknown as ExtensionContext);
	}
}

async function runSessionCompact(
	pi: ExtensionApiFake,
	sessionManager: SessionManager,
): Promise<void> {
	const handlers = pi.handlers.filter(
		(handler) => handler.eventName === "session_compact",
	);
	expect(handlers.length).toBeGreaterThan(0);
	for (const handler of handlers) {
		await handler.handler({ type: "session_compact" }, {
			sessionManager,
		} as unknown as ExtensionContext);
	}
}

async function runSessionShutdown(pi: ExtensionApiFake): Promise<void> {
	const sessionShutdowns = pi.handlers.filter(
		(handler) => handler.eventName === "session_shutdown",
	);
	expect(sessionShutdowns.length).toBeGreaterThan(0);
	for (const sessionShutdown of sessionShutdowns) {
		await sessionShutdown.handler(
			{ type: "session_shutdown" },
			{} as ExtensionContext,
		);
	}
}

async function runCommand(
	pi: ExtensionApiFake,
	name: string,
	options: {
		readonly notifications?: NotificationRecord[];
		readonly reloads?: string[];
	} = {},
): Promise<void> {
	const command = pi.commands.find((item) => item.name === name);
	expect(command).toBeDefined();
	await command?.handler("", {
		hasUI: true,
		ui: {
			notify(message: string, type?: "info" | "warning" | "error"): void {
				options.notifications?.push({ message, type });
			},
		},
		async waitForIdle(): Promise<void> {},
		async reload(): Promise<void> {
			options.reloads?.push(name);
		},
	} as ExtensionCommandContext);
}

async function prepareSuiteCacheDir(): Promise<string> {
	const suiteDir = await mkdtemp(join(tmpdir(), "mcp-wrapper-index-"));
	process.env[AGENT_SUITE_DIR_ENV] = suiteDir;
	return suiteDir;
}

function restoreSuiteDir(): void {
	if (previousSuiteDir === undefined) {
		delete process.env[AGENT_SUITE_DIR_ENV];
		return;
	}
	process.env[AGENT_SUITE_DIR_ENV] = previousSuiteDir;
}

async function resolvesWithin(
	promise: Promise<unknown>,
	milliseconds: number,
): Promise<boolean> {
	return (await Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) =>
			setTimeout(() => resolve(false), milliseconds),
		),
	])) as boolean;
}

function sessionManagerFromMessages(
	messages: ExtensionApiFake["messages"],
): SessionManager {
	return {
		getBranch: () =>
			messages.map((message) => ({
				type: "custom_message",
				...message,
			})),
	} as unknown as SessionManager;
}

async function runBeforeAgentStart(
	pi: ExtensionApiFake,
	systemPrompt = "Base prompt",
): Promise<string> {
	let currentPrompt = systemPrompt;
	for (const item of pi.handlers.filter(
		(handler) => handler.eventName === "before_agent_start",
	)) {
		const result = await item.handler(
			{
				type: "before_agent_start",
				prompt: "work",
				images: [],
				systemPrompt: currentPrompt,
				systemPromptOptions: {},
			},
			{} as ExtensionContext,
		);
		if (
			typeof result === "object" &&
			result !== null &&
			"systemPrompt" in result &&
			typeof result.systemPrompt === "string"
		) {
			currentPrompt = result.systemPrompt;
		}
	}

	return currentPrompt;
}

beforeEach(async () => {
	await prepareSuiteCacheDir();
});

afterEach(() => {
	restoreSuiteDir();
});

describe("mcp-wrapper extension", () => {
	test("registers no tools and reports no warning when config is missing", async () => {
		const pi = createExtensionApiFake();
		const notifications: NotificationRecord[] = [];

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {},
				},
			}),
		});

		await runSessionStart(pi, notifications);

		expect(pi.tools.map((tool) => tool.name)).toEqual(["activate_toolset"]);
		expect(pi.getActiveTools()).toEqual([]);
		expect(notifications).toEqual([]);
	});

	test("reports invalid config without registering tools", async () => {
		const pi = createExtensionApiFake();
		const notifications: NotificationRecord[] = [];

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "invalid",
				issue: "config must be an object",
			}),
		});

		await runSessionStart(pi, notifications);

		expect(pi.tools.map((tool) => tool.name)).toEqual(["activate_toolset"]);
		expect(pi.getActiveTools()).toEqual([]);
		expect(notifications).toEqual([
			{ message: "[mcp-wrapper] config must be an object", type: "warning" },
		]);
	});

	test("discovers MCP tools, registers Pi tools, and routes execution", async () => {
		// Purpose: discovered MCP metadata must produce one executable Pi tool with the configured result preview budget.
		// Input and expected output: one fake file tool registers, renders a bounded normalized preview, and routes execution to its server.
		// Edge case: preview rows are counted after newline normalization and width-aware wrapping.
		// Dependencies: isolated extension API and MCP manager fakes.
		const pi = createExtensionApiFake();
		const callResults: unknown[] = [];
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [
							{
								name: "read",
								description: "Read a file",
								inputSchema: { type: "object", title: "Read arguments" },
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async (route, _config, args) => {
				callResults.push({ route, args });
				return { content: [{ type: "text", text: "ok" }] };
			},
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 2,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		const notifications: NotificationRecord[] = [];
		await runSessionStart(pi, notifications);
		const tool = pi.tools.find(
			(candidate) => candidate.name === FILES_READ_TOOL_NAME,
		);
		expect(tool?.name).toBe(FILES_READ_TOOL_NAME);
		expect(tool?.description).toBe('Tool from MCP server "files": Read a file');
		expect(tool?.promptSnippet).toBe(
			'Tool from MCP server "files": Read a file',
		);
		if (tool?.renderResult === undefined) {
			throw new Error("expected MCP tool result renderer");
		}
		const previewLines = tool
			.renderResult(
				{
					content: [
						{
							type: "text",
							text: Array.from(
								{ length: 5 },
								(_, index) => `line ${index} ${"content ".repeat(20)}`,
							).join("\n"),
						},
					],
					details: {},
				},
				{ expanded: false, isPartial: false },
				THEME as never,
				RESULT_RENDER_CONTEXT,
			)
			.render(80);
		expect(previewLines).toHaveLength(3);
		expect(previewLines.join("\n")).toContain("more lines");
		expect(previewLines.join("\n")).toContain("total");
		const result = await tool.execute(
			"call-1",
			{ path: "/tmp/a" },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);

		expect(callResults).toEqual([
			{
				route: { serverKey: "files", mcpToolName: "read" },
				args: { path: "/tmp/a" },
			},
		]);
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(notifications).toEqual([
			{
				message:
					"[mcp-wrapper] MCP cache is empty. Discovering MCP tools before startup continues: files",
				type: "info",
			},
			{
				message: "[mcp-wrapper] MCPs: connected: files; tools: files_read",
				type: "info",
			},
		]);
	});

	test("publishes loaded eager and deferred MCP catalogs through composition", async () => {
		// Purpose: loaded metadata must register every definition while only eager tools start active.
		// Input and expected output: eager instructions persist at startup; activation exposes the deferred tool and its instructions in the result.
		// Edge case: activation uses the loaded catalog without another discovery or repeated instruction record.
		// Dependencies: shared toolset runtime, composition, MCP manager routing, and persistent custom messages.
		const pi = createExtensionApiFake();
		let discoveryCalls = 0;
		const manager = {
			discoverServers: async () => {
				discoveryCalls += 1;
				return {
					serverToolLists: [
						{
							serverKey: "eager",
							tools: [{ name: "read", inputSchema: { type: "object" } }],
						},
						{
							serverKey: "deferred",
							tools: [{ name: "search", inputSchema: { type: "object" } }],
						},
					],
					serverInstructions: [
						{ serverKey: "eager", instructions: "Use eager files." },
						{ serverKey: "deferred", instructions: "Use deferred search." },
					],
					failures: [],
				};
			},
			callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						eager: { type: "stdio", command: "eager", args: [], env: {} },
						deferred: {
							type: "stdio",
							command: "deferred",
							args: [],
							env: {},
							additionalInstructions: "Use deferred search carefully.",
							onDemand: {
								name: "search-suite",
								description: "Search when needed",
							},
						},
					},
				},
			}),
			loadCache: async () => null,
			saveCache: async () => {},
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi);
		expect(pi.tools.map((tool) => tool.name)).toEqual([
			"activate_toolset",
			"eager_read",
			"deferred_search",
		]);
		expect(pi.getActiveTools()).toEqual(["activate_toolset", "eager_read"]);
		expect(await runBeforeAgentStart(pi)).toBe("Base prompt");
		expect(pi.messages).toEqual([
			{
				customType: "mcp-instructions",
				content:
					'<mcp_instructions>\n  <server name="eager">\nUse eager files.\n  </server>\n</mcp_instructions>',
				display: false,
				details: {
					version: 1,
					serverKeys: ["eager"],
				},
			},
		]);
		expect(getToolsetRuntime(pi).getVisibleToolsets()).toEqual([
			{
				name: "search-suite",
				description: "Search when needed",
				toolNames: ["deferred_search"],
			},
		]);

		const restoredSessionManager = {
			getBranch: () =>
				pi.messages.map((message) => ({
					type: "custom_message",
					...message,
				})),
		} as unknown as SessionManager;
		await runSessionStart(pi, [], [], restoredSessionManager);
		expect(pi.messages).toHaveLength(1);

		const activation = pi.tools.find(
			(tool) => tool.name === "activate_toolset",
		);
		const activationResult = await activation?.execute(
			"activate-1",
			{ name: "search-suite" },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);

		expect(discoveryCalls).toBe(2);
		expect(pi.getActiveTools()).toEqual(["eager_read", "deferred_search"]);
		expect(activationResult?.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining("Use deferred search carefully."),
			},
		]);
		expect(await runBeforeAgentStart(pi)).toBe("Base prompt");
		expect(pi.messages).toHaveLength(1);

		const activatedSessionManager = {
			getBranch: () => [
				...pi.messages.map((message) => ({
					type: "custom_message",
					...message,
				})),
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "activate_toolset",
						isError: false,
						content: activationResult?.content,
						details: activationResult?.details,
					},
				},
			],
		} as unknown as SessionManager;
		await runSessionStart(pi, [], [], activatedSessionManager);
		expect(pi.messages).toHaveLength(1);

		const compactedSessionManager = {
			getBranch: () => [{ type: "compaction" }],
		} as unknown as SessionManager;
		await runSessionCompact(pi, compactedSessionManager);
		expect(pi.messages).toHaveLength(2);
		expect(pi.messages[1]?.content).toContain("Use eager files.");
		expect(pi.messages[1]?.content).toContain("Use deferred search carefully.");
		expect(pi.messageOptions[1]).toEqual({
			deliverAs: "steer",
			triggerTurn: false,
		});
	});

	test("restores resumed activation after cacheless live discovery finalizes the catalog", async () => {
		// Purpose: startup restoration must validate history against live metadata rather than the empty preload catalog.
		// Input and expected output: a cacheless resumed branch names the discovered toolset, which starts active without a stale warning.
		// Edge case: the preload catalog is empty even though live discovery returns the same configured deferred server.
		// Dependencies: shared toolset history restoration, MCP startup discovery, composition, and instruction filtering.
		const pi = createExtensionApiFake();
		const notifications: NotificationRecord[] = [];
		const sessionManager = {
			getBranch: () => [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "activate_toolset",
						isError: false,
						details: { version: 1, activeToolsets: ["search-suite"] },
					},
				},
			],
		} as unknown as SessionManager;
		const manager = managerWithCleanup({
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "deferred",
						tools: [{ name: "search", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [
					{ serverKey: "deferred", instructions: "Use deferred search." },
				],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		});
		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						deferred: {
							type: "stdio",
							command: "deferred",
							args: [],
							env: {},
							additionalInstructions: "Use deferred search carefully.",
							onDemand: {
								name: "search-suite",
								description: "Search when needed",
							},
						},
					},
				},
			}),
			loadCache: async () => null,
			saveCache: async () => {},
			createManager: () => manager,
		});

		await runSessionStart(pi, notifications, [], sessionManager);

		expect(pi.getActiveTools()).toEqual(["deferred_search"]);
		expect(getToolsetRuntime(pi).getVisibleToolsets()).toHaveLength(1);
		expect(pi.messages[0]?.content).toContain("Use deferred search carefully.");
		expect(await runBeforeAgentStart(pi)).toBe("Base prompt");
		expect(
			notifications.some(({ message }) => message.includes("stale activated")),
		).toBe(false);
	});

	test("omits deferred activation routes when metadata loading fails", async () => {
		// Purpose: only successfully loaded deferred metadata may enter the toolset catalog.
		// Input and expected output: discovery failure leaves no visible trigger or exact activation route.
		// Edge case: the generic activation definition remains registered but inactive.
		// Dependencies: existing MCP startup diagnostics and shared toolset runtime visibility.
		const pi = createExtensionApiFake();
		const notifications: NotificationRecord[] = [];
		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						missing: {
							type: "stdio",
							command: "missing",
							args: [],
							env: {},
							onDemand: {
								name: "missing-suite",
								description: "Use missing metadata",
							},
						},
					},
				},
			}),
			loadCache: async () => null,
			saveCache: async () => {},
			createManager: () =>
				managerWithCleanup({
					discoverServers: async () => ({
						serverToolLists: [],
						serverInstructions: [],
						failures: [{ serverKey: "missing", issue: "unavailable" }],
					}),
					callTool: async () => ({ content: [] }),
				}),
		});

		await runSessionStart(pi, notifications);

		expect(pi.getActiveTools()).toEqual([]);
		expect(getToolsetRuntime(pi).getVisibleToolsets()).toEqual([]);
		expect(getToolsetRuntime(pi).activate("missing-suite")).rejects.toThrow(
			"unknown toolset: missing-suite",
		);
		expect(
			notifications.some(({ message }) =>
				message.includes("missing (unavailable)"),
			),
		).toBe(true);
	});

	test("replaces a refreshed deferred catalog without transient stale or eager routes", async () => {
		// Purpose: catalog shrink and replacement must publish one observable composition state.
		// Input and expected output: old deferred metadata is replaced by new metadata while the old definition stays registered but inactive.
		// Edge case: the new deferred definition must never appear active before its provider restriction is installed.
		// Dependencies: repeated session startup models the established refresh-and-reload catalog boundary.
		const pi = createExtensionApiFake();
		const configs = [
			{
				serverKey: "old",
				toolsetName: "old-suite",
				toolName: "read",
			},
			{
				serverKey: "new",
				toolsetName: "new-suite",
				toolName: "search",
			},
		] as const;
		let configIndex = 0;
		const createConfig = (index: number) => {
			const item = configs[index] ?? configs[1];
			return {
				kind: "valid" as const,
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						[item.serverKey]: {
							type: "stdio" as const,
							command: item.serverKey,
							args: [],
							env: {},
							onDemand: {
								name: item.toolsetName,
								description: `Use ${item.toolsetName}`,
							},
						},
					},
				},
			};
		};
		let managerIndex = 0;
		const createManager = () => {
			const item = configs[managerIndex] ?? configs[1];
			managerIndex += 1;
			return managerWithCleanup({
				discoverServers: async () => ({
					serverToolLists: [
						{
							serverKey: item.serverKey,
							tools: [{ name: item.toolName, inputSchema: { type: "object" } }],
						},
					],
					serverInstructions: [],
					failures: [],
				}),
				callTool: async () => ({ content: [] }),
			});
		};
		await mcpWrapper(pi, {
			readConfig: async () => {
				const result = createConfig(configIndex);
				configIndex += 1;
				return result;
			},
			loadCache: async () => null,
			saveCache: async () => {},
			createManager,
		});

		await runSessionStart(pi);
		pi.activeToolHistory.length = 0;
		await runSessionStart(pi);

		expect(pi.tools.map((tool) => tool.name)).toEqual([
			"activate_toolset",
			"old_read",
			"new_search",
		]);
		expect(pi.getActiveTools()).toEqual(["activate_toolset"]);
		expect(
			pi.activeToolHistory.some((names) => names.includes("new_search")),
		).toBe(false);
		expect(
			getToolsetRuntime(pi)
				.getVisibleToolsets()
				.map(({ name }) => name),
		).toEqual(["new-suite"]);
		expect(getToolsetRuntime(pi).activate("old-suite")).rejects.toThrow(
			"unknown toolset: old-suite",
		);
	});

	test("shares dynamic presentation through one Pi runtime event bus", async () => {
		// Purpose: normal MCP registration and Subagents presentation must meet through Pi's shared extension event bus.
		// Input and expected output: one ExtensionAPI registers the dynamic tool, while the management consumer resolves exact renderers through the same runtime event bus.
		// Edge case: another event bus in the same process must still classify that dynamic name as unknown.
		// Dependencies: production mcp-wrapper session_start, public Pi event bus, and the Subagents presentation consumer.
		const runtimeEvents = createEventBus();
		const mcpPi = createExtensionApiFake(runtimeEvents);
		const managementPi = createExtensionApiFake(runtimeEvents);
		const runtimeSessionManager = SessionManager.inMemory("/tmp/runtime-one");
		const isolatedEvents = createEventBus();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [
							{
								name: "read",
								description: "Read a file",
								inputSchema: { type: "object" },
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;
		mcpWrapper(mcpPi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		// ACT: run the producer lifecycle, then let the management consumer resolve through the shared manager.
		await runSessionStart(mcpPi, [], [], runtimeSessionManager);
		const normalDefinition = mcpPi.tools.find(
			(tool) => tool.name === FILES_READ_TOOL_NAME,
		);
		if (normalDefinition === undefined) {
			throw new Error("MCP normal definition is missing");
		}
		const managementResolution = createToolPresentationRegistry(
			"/tmp",
			managementPi.events,
		).resolve(normalDefinition.name);
		const isolatedResolution = createToolPresentationRegistry(
			"/tmp",
			isolatedEvents,
		).resolve(normalDefinition.name);
		const managementCallRenderer = managementResolution.definition?.renderCall;
		if (managementCallRenderer === undefined) {
			throw new Error("MCP management call renderer is missing");
		}
		const managementCallLines = managementCallRenderer(
			{ path: "/tmp/file" },
			THEME as never,
			{ ...RESULT_RENDER_CONTEXT, args: { path: "/tmp/file" } },
		).render(80);

		// ASSERT: renderer identity matches through the shared event bus, and a distinct runtime event bus remains isolated.
		expect({
			separateExtensionApis: mcpPi !== managementPi,
			category: managementResolution.category,
			renderCall:
				managementResolution.definition?.renderCall ===
				normalDefinition.renderCall,
			renderResult:
				managementResolution.definition?.renderResult ===
				normalDefinition.renderResult,
			renderedCallHasName: managementCallLines
				.join("\n")
				.includes(FILES_READ_TOOL_NAME),
			isolatedCategory: isolatedResolution.category,
		}).toEqual({
			separateExtensionApis: true,
			category: "package",
			renderCall: true,
			renderResult: true,
			renderedCallHasName: true,
			isolatedCategory: "unknown",
		});
	});

	test("registers cached tools before session start", async () => {
		// Purpose: resumed history needs MCP tool renderers and its activation catalog before Pi emits session_start.
		// Input and expected output: a complete cache registers one deferred tool once and restores its branch activation at session start.
		// Edge case: cached startup restoration must not wait for background live discovery.
		// Dependencies: this test uses injected config, cache storage, and an in-memory manager fake.
		await prepareSuiteCacheDir();
		const pi = createExtensionApiFake();
		const serverConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: [],
			env: {},
			onDemand: {
				name: "files-suite",
				description: "Use cached files",
			},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(serverConfig),
					cachedAt: Date.now(),
					tools: [
						{
							name: "read",
							description: "Read cached file",
							inputSchema: { type: "object" },
						},
					],
					instructions: "Use cached file instructions.",
				},
			},
		});
		let discoveryCalls = 0;
		const manager = {
			discoverServers: async () => {
				discoveryCalls += 1;
				return new Promise<never>(() => {});
			},
			callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: serverConfig },
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		expect(
			pi.tools.map((tool) => ({
				name: tool.name,
				hasCallRenderer: typeof tool.renderCall === "function",
				hasResultRenderer: typeof tool.renderResult === "function",
			})),
		).toEqual([
			{
				name: "activate_toolset",
				hasCallRenderer: true,
				hasResultRenderer: true,
			},
			{
				name: FILES_READ_TOOL_NAME,
				hasCallRenderer: true,
				hasResultRenderer: true,
			},
		]);
		expect(discoveryCalls).toBe(0);
		const sessionManager = {
			getBranch: () => [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "activate_toolset",
						isError: false,
						details: { version: 1, activeToolsets: ["files-suite"] },
					},
				},
			],
		} as unknown as SessionManager;
		expect(
			await resolvesWithin(runSessionStart(pi, [], [], sessionManager), 25),
		).toBe(true);
		expect(pi.tools.map((tool) => tool.name)).toEqual([
			"activate_toolset",
			FILES_READ_TOOL_NAME,
		]);
		expect(pi.getActiveTools()).toEqual([FILES_READ_TOOL_NAME]);
		expect(pi.messages[0]?.content).toContain("Use cached file instructions.");
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("registers a manual MCP cache refresh command", async () => {
		// Purpose: users need a slash command that refreshes MCP metadata on demand.
		// Input and expected output: registering the extension adds one mcp-refresh command.
		// Edge case: command registration must not depend on config presence.
		// Dependencies: this test uses only the ExtensionAPI fake.
		const pi = createExtensionApiFake();

		await mcpWrapper(pi);

		expect(pi.commands.map((command) => command.name)).toContain("mcp-refresh");
	});

	test("refresh command ignores old cache, writes discovered metadata, and reloads", async () => {
		// Purpose: manual refresh must rebuild cache from live MCP discovery instead of trusting stale metadata.
		// Input and expected output: old cached tool read is replaced by discovered tool search, then reload runs once.
		// Edge case: successful refresh does not emit a success notification.
		// Dependencies: this test uses metadata cache, the command handler, and an in-memory manager fake.
		const pi = createExtensionApiFake();
		const serverConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: [],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(serverConfig),
					cachedAt: Date.now(),
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				},
			},
		});
		let closeAllCalls = 0;
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [
							{
								name: "search",
								description: "Search files",
								inputSchema: { type: "object" },
							},
						],
					},
				],
				serverInstructions: [
					{ serverKey: "files", instructions: "Use refreshed files." },
				],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
			closeAll: async () => {
				closeAllCalls += 1;
			},
		};
		const notifications: NotificationRecord[] = [];
		const reloads: string[] = [];

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: serverConfig },
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runCommand(pi, "mcp-refresh", { notifications, reloads });

		const cache = await loadMcpWrapperCache();
		expect(cache?.servers["files"]?.tools.map((tool) => tool.name)).toEqual([
			"search",
		]);
		expect(cache?.servers["files"]?.instructions).toBe("Use refreshed files.");
		expect(reloads).toEqual(["mcp-refresh"]);
		expect(notifications).toEqual([]);
		expect(closeAllCalls).toBe(1);
	});

	test("refresh command removes cached metadata for servers that fail discovery", async () => {
		// Purpose: partial refresh failures must not keep stale tools for failed servers.
		// Input and expected output: docs exists only in old cache, docs discovery fails, and the saved cache contains only files.
		// Edge case: the command still reloads because the successfully discovered cache was saved.
		// Dependencies: this test uses metadata cache, the command handler, and an in-memory manager fake.
		const pi = createExtensionApiFake();
		const filesConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: ["files.js"],
			env: {},
		};
		const docsConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: ["docs.js"],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(filesConfig),
					cachedAt: Date.now(),
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				},
				docs: {
					configHash: computeMcpServerConfigHash(docsConfig),
					cachedAt: Date.now(),
					tools: [{ name: "search", inputSchema: { type: "object" } }],
				},
			},
		});
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [{ serverKey: "docs", issue: "connection failed" }],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;
		const notifications: NotificationRecord[] = [];
		const reloads: string[] = [];

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: filesConfig, docs: docsConfig },
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runCommand(pi, "mcp-refresh", { notifications, reloads });

		const cache = await loadMcpWrapperCache();
		expect(Object.keys(cache?.servers ?? {})).toEqual(["files"]);
		expect(reloads).toEqual(["mcp-refresh"]);
		expect(notifications).toEqual([
			{
				message:
					"[mcp-wrapper] MCP refresh completed with failures: docs (connection failed)",
				type: "warning",
			},
		]);
	});

	test("refresh command does not reload when saving cache fails", async () => {
		// Purpose: reload must not apply stale metadata after a failed cache write.
		// Input and expected output: saveCache rejects, command reports a warning, and reload is not called.
		// Edge case: the discovery manager is still closed after the failure.
		// Dependencies: this test uses dependency-injected cache writing and an in-memory manager fake.
		const pi = createExtensionApiFake();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;
		const notifications: NotificationRecord[] = [];
		const reloads: string[] = [];

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
			saveCache: async () => {
				throw new Error("disk full");
			},
		});

		await runCommand(pi, "mcp-refresh", { notifications, reloads });

		expect(reloads).toEqual([]);
		expect(notifications).toEqual([
			{
				message: "[mcp-wrapper] failed to save MCP metadata cache: disk full",
				type: "warning",
			},
		]);
	});

	test("manual refresh is not overwritten by an older background refresh", async () => {
		// Purpose: a pending automatic refresh must not replace the cache written by /mcp-refresh.
		// Input and expected output: background discovery returns old metadata after manual refresh, but cache keeps the manual metadata.
		// Edge case: the background refresh started before the manual refresh.
		// Dependencies: this test uses metadata cache, command handling, and deferred discovery fakes.
		const pi = createExtensionApiFake();
		const serverConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: [],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(serverConfig),
					cachedAt: Date.now(),
					tools: [{ name: "cached", inputSchema: { type: "object" } }],
				},
			},
		});
		const backgroundDiscovery = deferred<{
			readonly serverToolLists: readonly {
				readonly serverKey: string;
				readonly tools: readonly {
					readonly name: string;
					readonly inputSchema: unknown;
				}[];
			}[];
			readonly serverInstructions: readonly [];
			readonly failures: readonly [];
		}>();
		const startupManager = {
			discoverServers: async () => {
				throw new Error("startup manager must use cache");
			},
			callTool: async () => ({ content: [] }),
		};
		const backgroundManager = {
			discoverServers: async () => backgroundDiscovery.promise,
			callTool: async () => ({ content: [] }),
		};
		const commandManager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "manual", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		};
		const managers = [startupManager, backgroundManager, commandManager];
		const nextManager = () => {
			const manager = managers.shift();
			if (manager === undefined) {
				throw new Error("expected a manager fake");
			}
			return managerWithCleanup(manager);
		};

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: serverConfig },
				},
			}),
			createManager: nextManager,
		});

		await runSessionStart(pi);
		await runCommand(pi, "mcp-refresh");
		backgroundDiscovery.resolve({
			serverToolLists: [
				{
					serverKey: "files",
					tools: [{ name: "background", inputSchema: { type: "object" } }],
				},
			],
			serverInstructions: [],
			failures: [],
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		const cache = await loadMcpWrapperCache();
		expect(cache?.servers["files"]?.tools.map((tool) => tool.name)).toEqual([
			"manual",
		]);
	});

	test("manual refresh writes after a background save that is already in progress", async () => {
		// Purpose: manual refresh must be the last cache write even when a background save has already started.
		// Input and expected output: background save is paused, manual refresh starts, background save resumes, and cache keeps manual metadata.
		// Edge case: generation checks cannot cancel a saveCache call that already began.
		// Dependencies: this test uses injected cache writing, metadata cache, and deferred save control.
		const pi = createExtensionApiFake();
		const serverConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: [],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(serverConfig),
					cachedAt: Date.now(),
					tools: [{ name: "cached", inputSchema: { type: "object" } }],
				},
			},
		});
		const backgroundSaveStarted = deferred<void>();
		const backgroundSaveFinished = deferred<void>();
		const releaseBackgroundSave = deferred<void>();
		const startupManager = {
			discoverServers: async () => {
				throw new Error("startup manager must use cache");
			},
			callTool: async () => ({ content: [] }),
		};
		const backgroundManager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "background", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		};
		const commandManager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "manual", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		};
		const managers = [startupManager, backgroundManager, commandManager];
		const nextManager = () => {
			const manager = managers.shift();
			if (manager === undefined) {
				throw new Error("expected a manager fake");
			}
			return managerWithCleanup(manager);
		};
		let saveCallCount = 0;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: serverConfig },
				},
			}),
			createManager: nextManager,
			saveCache: async (cache) => {
				saveCallCount += 1;
				const currentSaveCall = saveCallCount;
				if (currentSaveCall === 2) {
					backgroundSaveStarted.resolve();
					await releaseBackgroundSave.promise;
				}
				await saveMcpWrapperCache(cache);
				if (currentSaveCall === 2) {
					backgroundSaveFinished.resolve();
				}
			},
		});

		await runSessionStart(pi);
		await backgroundSaveStarted.promise;
		const command = runCommand(pi, "mcp-refresh");
		await new Promise((resolve) => setTimeout(resolve, 0));
		releaseBackgroundSave.resolve();
		await command;
		await backgroundSaveFinished.promise;

		const cache = await loadMcpWrapperCache();
		expect(cache?.servers["files"]?.tools.map((tool) => tool.name)).toEqual([
			"manual",
		]);
	});

	test("closes the active manager and clears instructions on session shutdown", async () => {
		// Purpose: Pi lifecycle cleanup must release live MCP clients and remove prompt-visible server instructions.
		// Input and expected output: startup registers one server with instructions, then shutdown calls closeAll once and the prompt returns to its base text.
		// Edge case: active tools may still contain old tool names after shutdown.
		// Dependencies: this test uses the mcp-wrapper entry point, an in-memory manager fake, and the ExtensionAPI fake.
		const pi = createExtensionApiFake();
		let closeAllCalls = 0;
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [
					{ serverKey: "files", instructions: "Use this server for files." },
				],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
			closeAll: async () => {
				closeAllCalls += 1;
			},
		};

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi);
		expect(pi.messages[0]?.content).toContain("Use this server for files.");
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");

		await runSessionShutdown(pi);

		expect(closeAllCalls).toBe(1);
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("closes startup manager and keeps instructions cleared when shutdown happens during discovery", async () => {
		// Purpose: shutdown during startup discovery must not leave a live manager or restore MCP instructions after shutdown.
		// Input and expected output: discovery completes after shutdown, closeAll runs once, and the prompt stays unchanged.
		// Edge case: shutdown can happen before session_start handler finishes.
		// Dependencies: this test uses the mcp-wrapper entry point, a deferred manager fake, and the ExtensionAPI fake.
		const pi = createExtensionApiFake();
		const discovery = deferred<{
			readonly serverToolLists: readonly {
				readonly serverKey: string;
				readonly tools: readonly {
					readonly name: string;
					readonly inputSchema: unknown;
				}[];
			}[];
			readonly serverInstructions: readonly {
				readonly serverKey: string;
				readonly instructions: string;
			}[];
			readonly failures: readonly [];
		}>();
		let closeAllCalls = 0;
		const manager = {
			discoverServers: async () => discovery.promise,
			callTool: async () => ({ content: [] }),
			closeAll: async () => {
				closeAllCalls += 1;
			},
		};

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		const startup = runSessionStart(pi);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await runSessionShutdown(pi);
		discovery.resolve({
			serverToolLists: [
				{
					serverKey: "files",
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				},
			],
			serverInstructions: [
				{ serverKey: "files", instructions: "Use this server for files." },
			],
			failures: [],
		});
		await startup;
		pi.setActiveTools([FILES_READ_TOOL_NAME]);

		expect(closeAllCalls).toBe(1);
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("closes the background refresh manager after cached-server discovery", async () => {
		// Purpose: cache refresh must not leave a discovery-only MCP connection alive after metadata update.
		// Input and expected output: startup uses cached metadata, background refresh uses a separate manager and closes it after discovery.
		// Edge case: cached startup registers tools without waiting for live discovery.
		// Dependencies: this test uses the mcp-wrapper entry point, metadata cache, and manager fakes.
		await prepareSuiteCacheDir();
		const pi = createExtensionApiFake();
		const serverConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: [],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(serverConfig),
					cachedAt: Date.now(),
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				},
			},
		});
		let refreshCloseCalls = 0;
		const startupManager = {
			discoverServers: async () => {
				throw new Error("startup manager must not refresh cached servers");
			},
			callTool: async () => ({ content: [] }),
		};
		const refreshManager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
			closeAll: async () => {
				refreshCloseCalls += 1;
			},
		};
		const managers = [startupManager, refreshManager];
		const nextManager = () => {
			const manager = managers.shift();
			if (manager === undefined) {
				throw new Error("expected a manager fake");
			}
			return managerWithCleanup(manager);
		};

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: serverConfig },
				},
			}),
			createManager: nextManager,
		});

		await runSessionStart(pi);
		const cleanupFinished = await resolvesWithin(
			new Promise<void>((resolve) => {
				const poll = (): void => {
					if (refreshCloseCalls === 1) {
						resolve();
						return;
					}
					setTimeout(poll, 0);
				};
				poll();
			}),
			100,
		);

		expect(pi.tools.some((tool) => tool.name === FILES_READ_TOOL_NAME)).toBe(
			true,
		);
		expect(cleanupFinished).toBe(true);
		expect(refreshCloseCalls).toBe(1);
	});

	test("closes the background refresh manager after cached-server discovery failure", async () => {
		// Purpose: failed cache refresh must still release the temporary MCP connection manager.
		// Input and expected output: background discovery rejects and closeAll still runs once.
		// Edge case: cleanup must run through the failure path.
		// Dependencies: this test uses the mcp-wrapper entry point, metadata cache, and manager fakes.
		await prepareSuiteCacheDir();
		const pi = createExtensionApiFake();
		const notifications: NotificationRecord[] = [];
		const serverConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: [],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				files: {
					configHash: computeMcpServerConfigHash(serverConfig),
					cachedAt: Date.now(),
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				},
			},
		});
		let refreshCloseCalls = 0;
		const startupManager = {
			discoverServers: async () => ({
				serverToolLists: [],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		};
		const refreshManager = {
			discoverServers: async () => {
				throw new Error("refresh failed");
			},
			callTool: async () => ({ content: [] }),
			closeAll: async () => {
				refreshCloseCalls += 1;
			},
		};
		const managers = [startupManager, refreshManager];
		const nextManager = () => {
			const manager = managers.shift();
			if (manager === undefined) {
				throw new Error("expected a manager fake");
			}
			return managerWithCleanup(manager);
		};

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { files: serverConfig },
				},
			}),
			createManager: nextManager,
		});

		await runSessionStart(pi, notifications);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(refreshCloseCalls).toBe(1);
		expect(notifications).toContainEqual({
			message:
				"[mcp-wrapper] failed to refresh MCP metadata cache: refresh failed",
			type: "warning",
		});
	});

	test("waits for servers missing from partial cache and notifies the user", async () => {
		await prepareSuiteCacheDir();
		const pi = createExtensionApiFake();
		const cachedConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: ["cached.js"],
			env: {},
		};
		const missingConfig: McpServerConfig = {
			type: "stdio",
			command: "node",
			args: ["missing.js"],
			env: {},
		};
		await saveMcpWrapperCache({
			version: 1,
			servers: {
				cached: {
					configHash: computeMcpServerConfigHash(cachedConfig),
					cachedAt: Date.now(),
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				},
			},
		});
		const backgroundRefreshSaved = deferred<void>();
		const discoveredServerMaps: Readonly<Record<string, McpServerConfig>>[] =
			[];
		let saveCount = 0;
		const manager = {
			discoverServers: async (servers) => {
				discoveredServerMaps.push(servers);
				if (servers["cached"] !== undefined) {
					return {
						serverToolLists: [
							{
								serverKey: "cached",
								tools: [{ name: "read", inputSchema: { type: "object" } }],
							},
						],
						serverInstructions: [],
						failures: [],
					};
				}
				return {
					serverToolLists: [
						{
							serverKey: "missing",
							tools: [{ name: "search", inputSchema: { type: "object" } }],
						},
					],
					serverInstructions: [
						{ serverKey: "missing", instructions: "Use missing server." },
					],
					failures: [],
				};
			},
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;
		const notifications: NotificationRecord[] = [];

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: { cached: cachedConfig, missing: missingConfig },
				},
			}),
			createManager: () => managerWithCleanup(manager),
			saveCache: async (cache) => {
				saveCount += 1;
				await saveMcpWrapperCache(cache);
				if (saveCount === 2) {
					backgroundRefreshSaved.resolve();
				}
			},
		});

		await runSessionStart(pi, notifications);

		expect(discoveredServerMaps[0]).toEqual({ missing: missingConfig });
		expect(pi.tools.map((tool) => tool.name)).toEqual([
			"activate_toolset",
			"cached_read",
			"missing_search",
		]);
		expect(notifications).toContainEqual({
			message:
				"[mcp-wrapper] MCP cache is missing for 1 server. Discovering MCP tools before startup continues: missing",
			type: "info",
		});
		expect(discoveredServerMaps[1]).toEqual({ cached: cachedConfig });
		expect(await resolvesWithin(backgroundRefreshSaved.promise, 25)).toBe(true);
		const cache = await loadMcpWrapperCache();
		expect(Object.keys(cache?.servers ?? {}).sort()).toEqual([
			"cached",
			"missing",
		]);
	});

	test("uses fallback prompt snippet when MCP tool has no description", async () => {
		const pi = createExtensionApiFake();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi);

		const tool = pi.tools.find(
			(candidate) => candidate.name === FILES_READ_TOOL_NAME,
		);
		expect(tool?.description).toBe('Tool from MCP server "files".');
		expect(tool?.promptSnippet).toBe('Tool from MCP server "files".');
	});

	test("truncates long prompt snippets at a word boundary", async () => {
		const pi = createExtensionApiFake();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [
							{
								name: "read",
								description: "alpha ".repeat(20),
								inputSchema: { type: "object" },
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi);

		const tool = pi.tools.find(
			(candidate) => candidate.name === FILES_READ_TOOL_NAME,
		);
		expect(tool?.description).toBe(
			`Tool from MCP server "files": ${"alpha ".repeat(20).trim()}`,
		);
		expect(tool?.promptSnippet).toBe(
			'Tool from MCP server "files": alpha alpha alpha alpha alpha alpha alpha alpha alpha alpha alpha...',
		);
	});

	test("appends MCP initialize instructions only for servers with active Pi tools", async () => {
		const pi = createExtensionApiFake();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "docs&server",
						tools: [{ name: "search", inputSchema: { type: "object" } }],
					},
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
					{
						serverKey: "empty",
						tools: [{ name: "!!!", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [
					{
						serverKey: "docs&server",
						instructions: "Use this server. Do not call <private>.",
					},
					{
						serverKey: "files",
						instructions: "Use this server for files.",
					},
					{
						serverKey: "empty",
						instructions: "This server has no registered tools.",
					},
				],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						"docs&server": {
							type: "stdio",
							command: "node",
							args: [],
							env: {},
							additionalInstructions: "Local docs guidance.",
						},
						files: { type: "stdio", command: "node", args: [], env: {} },
						empty: {
							type: "stdio",
							command: "node",
							args: [],
							env: {},
							additionalInstructions: "No accepted tool guidance.",
						},
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		getAgentRuntimeComposition(pi).setRestrictiveToolNames("test-policy", [
			"docs_server_search",
		]);
		await runSessionStart(pi);

		expect(pi.messages[0]?.content).toBe(`<mcp_instructions>
  <server name="docs&amp;server">
Use this server. Do not call &lt;private>.

Local docs guidance.
  </server>
</mcp_instructions>`);
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("renders local MCP instructions for an eligible server without protocol instructions", async () => {
		const pi = createExtensionApiFake();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{ serverKey: "alpha", tools: [{ name: "read", inputSchema: {} }] },
					{ serverKey: "beta", tools: [{ name: "search", inputSchema: {} }] },
				],
				serverInstructions: [],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						alpha: {
							type: "stdio",
							command: "node",
							args: [],
							env: {},
							additionalInstructions: "Alpha local guidance.",
						},
						beta: {
							type: "stdio",
							command: "node",
							args: [],
							env: {},
							additionalInstructions: "Beta local guidance.",
						},
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi);
		expect(pi.messages[0]?.content).toBe(`<mcp_instructions>
  <server name="alpha">
Alpha local guidance.
  </server>
  <server name="beta">
Beta local guidance.
  </server>
</mcp_instructions>`);
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("omits MCP initialize instructions when no registered MCP tool is active", async () => {
		// Purpose: MCP instructions must not expose server guidance when the active agent cannot call that server.
		// Input and expected output: a server registers one Pi tool and one instruction, but active tools are empty, so the prompt stays unchanged.
		// Edge case: registration alone is not enough to expose instructions.
		// Dependencies: this test uses only the mcp-wrapper entry point, an in-memory manager fake, and the ExtensionAPI fake.
		const pi = createExtensionApiFake();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [
					{ serverKey: "files", instructions: "Use this server for files." },
				],
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		getAgentRuntimeComposition(pi).setRestrictiveToolNames("test-policy", []);
		await runSessionStart(pi);

		expect(pi.messages).toEqual([]);
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("replaces MCP instructions when configured servers are removed", async () => {
		// Purpose: restoration must replace stale instructions rather than only proving coverage for active servers.
		// Input and expected output: files plus search becomes files only, then an explicit empty replacement.
		// Edge case: retained files instructions must not hide stale search instructions in an older aggregate record.
		// Dependencies: live discovery, session restoration, and MCP instruction replacement semantics.
		const pi = createExtensionApiFake();
		let configuredServers: Array<"files" | "search"> = ["files", "search"];
		const manager = {
			discoverServers: async () => ({
				serverToolLists: configuredServers.map((serverKey) => ({
					serverKey,
					tools: [
						{
							name: serverKey === "files" ? "read" : "lookup",
							inputSchema: { type: "object" },
						},
					],
				})),
				serverInstructions: configuredServers.map((serverKey) => ({
					serverKey,
					instructions: `Use this server for ${serverKey}.`,
				})),
				failures: [],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: configuredServers.length > 0,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						...(configuredServers.includes("files")
							? {
									files: {
										type: "stdio" as const,
										command: "node",
										args: [],
										env: {},
									},
								}
							: {}),
						...(configuredServers.includes("search")
							? {
									search: {
										type: "stdio" as const,
										command: "node",
										args: [],
										env: {},
									},
								}
							: {}),
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi);
		expect(pi.messages).toHaveLength(1);
		expect(pi.messages[0]?.content).toContain('name="files"');
		expect(pi.messages[0]?.content).toContain('name="search"');

		configuredServers = ["files"];
		await runSessionStart(pi, [], [], sessionManagerFromMessages(pi.messages));
		expect(pi.messages).toHaveLength(2);
		expect(pi.messages[1]?.content).toContain('name="files"');
		expect(pi.messages[1]?.content).not.toContain('name="search"');

		configuredServers = [];
		await runSessionStart(pi, [], [], sessionManagerFromMessages(pi.messages));
		expect(pi.messages).toHaveLength(3);
		expect(pi.messages[2]?.content).toBe("<mcp_instructions />");
		expect(await runBeforeAgentStart(pi, "Base prompt")).toBe("Base prompt");
	});

	test("reports discovery failures and catalog rejections at startup", async () => {
		const pi = createExtensionApiFake();
		const notifications: NotificationRecord[] = [];
		const statuses: Array<{ readonly key: string; readonly text: string }> = [];
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "123-files",
						tools: [{ name: "read", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [{ serverKey: "bad/server", issue: "connection failed" }],
			}),
			callTool: async () => ({ content: [] }),
		} satisfies Pick<McpClientManager, "discoverServers" | "callTool">;

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						"123-files": { type: "stdio", command: "node", args: [], env: {} },
						"bad/server": { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});

		await runSessionStart(pi, notifications, statuses);

		expect(pi.tools.map((tool) => tool.name)).toEqual(["activate_toolset"]);
		expect(pi.getActiveTools()).toEqual([]);
		expect(statuses).toEqual([
			{ key: "mcp-bad-server", text: "bad/server: connection failed" },
			{
				key: "mcp-123-files",
				text: "123-files: server key slug must start with an ASCII letter or underscore",
			},
		]);
		expect(notifications).toEqual([
			{
				message:
					"[mcp-wrapper] MCP cache is empty. Discovering MCP tools before startup continues: 123-files, bad/server",
				type: "info",
			},
			{
				message:
					"[mcp-wrapper] MCPs: connected: 123-files; failed: bad/server (connection failed); rejected: 123-files (server key slug must start with an ASCII letter or underscore)",
				type: "warning",
			},
		]);
	});

	test("registers no tools when config disables the extension", async () => {
		const pi = createExtensionApiFake();

		mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: false,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {},
				},
			}),
		});

		await runSessionStart(pi);

		expect(pi.tools.map((tool) => tool.name)).toEqual(["activate_toolset"]);
		expect(pi.getActiveTools()).toEqual([]);
	});
});

async function flushMcpMicrotasks(): Promise<void> {
	for (let i = 0; i < 20; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

describe("mcp-wrapper background integration", () => {
	test("registers background/wait_seconds lazily resolves coordinator even when loaded before background-tools", async () => {
		const pi = createExtensionApiFake();
		const callRecords: Array<{
			readonly args: Record<string, unknown>;
			readonly signal: AbortSignal | undefined;
		}> = [];
		const gate = deferred<void>();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "files",
						tools: [
							{
								name: "read",
								inputSchema: {
									type: "object",
									properties: { path: { type: "string" } },
									required: ["path"],
									additionalProperties: false,
								},
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool(
				_route: unknown,
				_config: unknown,
				args: Record<string, unknown>,
				signal?: AbortSignal,
			) {
				callRecords.push({ args, signal });
				await gate.promise;
				return { content: [{ type: "text", text: "file contents" }] };
			},
		} as unknown as Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						files: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});
		// Extension factories finish before Pi starts the session and publishes its tool schemas.
		getOrCreateBackgroundTaskCoordinator(pi);
		await runSessionStart(pi);

		const tool = pi.tools.find((t) => t.name === FILES_READ_TOOL_NAME);
		if (tool === undefined) {
			throw new Error("expected files_read tool");
		}
		const schema = tool.parameters as unknown as {
			readonly properties: Record<
				string,
				{ readonly type?: string; readonly minimum?: number }
			>;
		};
		expect(Object.keys(schema.properties)).toEqual([
			"path",
			"background",
			"wait_seconds",
		]);
		expect(schema.properties["wait_seconds"]?.minimum).toBeUndefined();

		const immediate = await tool.execute(
			"mcp-bg-1",
			{ path: "/tmp/a", background: true, wait_seconds: 0 },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		expect(
			immediate.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
		).toContain("moved to background");
		expect(callRecords).toHaveLength(1);
		expect(callRecords[0]?.args).toEqual({ path: "/tmp/a" });
		expect(callRecords[0]?.signal).toBeInstanceOf(AbortSignal);
		expect(pi.messages).toHaveLength(0);

		gate.resolve();
		await flushMcpMicrotasks();

		expect(pi.messages).toHaveLength(1);
		const callback = pi.messages[0];
		expect(callback?.customType).toBe(BACKGROUND_TASK_RESULT_CUSTOM_TYPE);
		expect((callback?.details as BackgroundTaskResultDetails).status).toBe(
			"completed",
		);
		expect(callback?.content).toContain("file contents");
	});

	test.each([
		{
			constraint: { required: ["background"] },
			upstream: { background: "upstream-mode" },
		},
		{
			constraint: { dependentRequired: { job: ["background"] } },
			upstream: { job: "a", background: true },
		},
		{
			constraint: { dependentRequired: { background: ["job"] } },
			upstream: { job: "a", background: true },
		},
		{
			constraint: {
				properties: { queue: { type: "string" } },
				dependentSchemas: { background: { required: ["queue"] } },
			},
			upstream: { queue: "fast", background: true },
		},
	])("preserves colliding upstream background property (%j) while wait_seconds controls detachment", async ({
		constraint,
		upstream,
	}) => {
		const pi = createExtensionApiFake();
		const callRecords: Record<string, unknown>[] = [];
		const gate = deferred<void>();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "fake",
						tools: [
							{
								name: "slow",
								inputSchema: {
									type: "object",
									...constraint,
								},
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool(
				_route: unknown,
				_config: unknown,
				args: Record<string, unknown>,
			) {
				callRecords.push(args);
				await gate.promise;
				return {
					content: [{ type: "image", data: "abc", mimeType: "image/png" }],
				};
			},
		} as unknown as Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});
		await runSessionStart(pi);
		getOrCreateBackgroundTaskCoordinator(pi);

		const tool = pi.tools.find((t) => t.name === "fake_slow");
		if (tool === undefined) {
			throw new Error("expected fake_slow tool");
		}
		const updates: unknown[] = [];
		const callerController = new AbortController();

		const bgResult = await tool.execute(
			"mcp-wait-1",
			{ ...upstream, wait_seconds: 0.02 },
			callerController.signal,
			(partial) => updates.push(partial),
			TOOL_CONTEXT,
		);

		expect(updates.length).toBeGreaterThanOrEqual(1);
		expect(
			bgResult.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
		).toContain("moved to background");
		// Colliding upstream `background` preserved; wrapper-owned `wait_seconds` stripped
		expect(callRecords).toEqual([upstream]);

		const partialRender = tool
			.renderResult?.(
				{
					content: [{ type: "text", text: "Calling fake_slow..." }],
					details: {},
				},
				{ expanded: false, isPartial: true },
				THEME as never,
				RESULT_RENDER_CONTEXT,
			)
			.render(120)
			.join("\n");
		expect(partialRender).not.toContain("press ctrl+b for background");

		gate.resolve();
		await flushMcpMicrotasks();

		expect(pi.messages).toHaveLength(1);
		expect(
			(pi.messages[0]?.details as BackgroundTaskResultDetails).status,
		).toBe("completed");
		expect(pi.messages[0]?.content).toContainEqual({
			type: "image",
			data: "abc",
			mimeType: "image/png",
		});
	});

	test("preserves colliding upstream wait_seconds via dependentSchemas while background=true triggers immediate backgrounding", async () => {
		const pi = createExtensionApiFake();
		const callRecords: Record<string, unknown>[] = [];
		const gate = deferred<void>();
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "fake",
						tools: [
							{
								name: "slow_wait",
								inputSchema: {
									type: "object",
									properties: { queue: { type: "string" } },
									dependentSchemas: {
										wait_seconds: { required: ["queue"] },
									},
								},
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool(
				_route: unknown,
				_config: unknown,
				args: Record<string, unknown>,
			) {
				callRecords.push(args);
				await gate.promise;
				return { content: [{ type: "text", text: "wait-ok" }] };
			},
		} as unknown as Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});
		await runSessionStart(pi);
		getOrCreateBackgroundTaskCoordinator(pi);

		const tool = pi.tools.find((t) => t.name === "fake_slow_wait");
		if (tool === undefined) {
			throw new Error("expected fake_slow_wait tool");
		}
		const bgResult = await tool.execute(
			"mcp-dep-wait-1",
			{ queue: "fast", wait_seconds: 0, background: true },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		expect(
			bgResult.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
		).toContain("moved to background");
		expect(callRecords).toEqual([{ queue: "fast", wait_seconds: 0 }]);

		gate.resolve();
		await flushMcpMicrotasks();
		expect(pi.messages).toHaveLength(1);
	});

	test("reports MCP isError=true as failed, aborts on Escape, and validates wait_seconds", async () => {
		const pi = createExtensionApiFake();
		let abortedSeen = false;
		let callMode: "error" | "hang" = "error";
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "fake",
						tools: [
							{
								name: "op",
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool(
				_route: unknown,
				_config: unknown,
				_args: Record<string, unknown>,
				signal?: AbortSignal,
			) {
				if (callMode === "error") {
					return {
						content: [{ type: "text", text: "mcp protocol failure" }],
						isError: true,
					};
				}
				return new Promise((_, reject) => {
					signal?.addEventListener(
						"abort",
						() => {
							abortedSeen = true;
							reject(new DOMException("aborted", "AbortError"));
						},
						{ once: true },
					);
				});
			},
		} as unknown as Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});
		await runSessionStart(pi);
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);

		const tool = pi.tools.find((t) => t.name === "fake_op");
		if (tool === undefined) {
			throw new Error("expected fake_op tool");
		}

		await expect(
			tool.execute(
				"mcp-bad-wait",
				{ wait_seconds: -1 },
				undefined,
				undefined,
				TOOL_CONTEXT,
			),
		).rejects.toThrow("Invalid wait_seconds");

		await tool.execute(
			"mcp-is-err",
			{ background: true },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		await flushMcpMicrotasks();

		expect(pi.messages).toHaveLength(1);
		const failedDetails = pi.messages[0]
			?.details as BackgroundTaskResultDetails;
		expect(failedDetails.status).toBe("failed");
		expect(failedDetails.error).toContain("mcp protocol failure");

		callMode = "hang";
		await tool.execute(
			"mcp-abort",
			{ background: true },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		await flushMcpMicrotasks();

		coordinator.handleAgentEnd(
			{
				type: "agent_end",
				messages: [{ role: "assistant", stopReason: "aborted" } as never],
			},
			{ signal: undefined } as unknown as ExtensionContext,
		);
		await flushMcpMicrotasks();

		expect(abortedSeen).toBe(true);
		expect(pi.messages).toHaveLength(1);

		// Child process bypass check
		const childPi = createExtensionApiFake();
		getOrCreateBackgroundTaskCoordinator(childPi);
		let childCallCount = 0;
		const childManager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "fake",
						tools: [{ name: "op", inputSchema: { type: "object" } }],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool() {
				childCallCount += 1;
				return { content: [{ type: "text", text: "child sync" }] };
			},
		} as unknown as Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(childPi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(childManager),
			env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
		});
		await runSessionStart(childPi);
		const childTool = childPi.tools.find((t) => t.name === "fake_op");
		const childProps = (
			childTool?.parameters as unknown as {
				readonly properties?: Record<string, unknown>;
			}
		)?.properties;
		expect(childProps?.["background"]).toBeUndefined();
		expect(childProps?.["wait_seconds"]).toBeUndefined();
		const childResult = await childTool?.execute(
			"mcp-child",
			{ background: true },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		expect(childCallCount).toBe(1);
		expect(childResult?.content).toEqual([
			{ type: "text", text: "child sync" },
		]);
		expect(childPi.messages).toHaveLength(0);

		// RPC omits package background parameters from MCP schemas even when it has UI.
		const nonUiPi = createExtensionApiFake();
		getOrCreateBackgroundTaskCoordinator(nonUiPi);
		await mcpWrapper(nonUiPi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(childManager),
		});
		for (const handler of nonUiPi.handlers.filter(
			(h) => h.eventName === "session_start",
		)) {
			await handler.handler({ type: "session_start", reason: "startup" }, {
				hasUI: true,
				mode: "rpc",
				sessionManager: SessionManager.inMemory(),
				ui: { notify() {}, setStatus() {} },
			} as unknown as ExtensionContext);
		}
		const nonUiTool = nonUiPi.tools.find((t) => t.name === "fake_op");
		const nonUiProps = (
			nonUiTool?.parameters as unknown as {
				readonly properties?: Record<string, unknown>;
			}
		)?.properties;
		expect(nonUiProps?.["background"]).toBeUndefined();
		expect(nonUiProps?.["wait_seconds"]).toBeUndefined();
	});

	test("preserves own __proto__ property without mutating prototype in forwarded MCP args", async () => {
		const pi = createExtensionApiFake();
		const callRecords: Record<string, unknown>[] = [];
		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "fake",
						tools: [
							{
								name: "echo",
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool(
				_route: unknown,
				_config: unknown,
				args: Record<string, unknown>,
			) {
				callRecords.push(args);
				return { content: [{ type: "text", text: "ok" }] };
			},
		} as unknown as Pick<McpClientManager, "discoverServers" | "callTool">;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});
		await runSessionStart(pi);

		const tool = pi.tools.find((t) => t.name === "fake_echo");
		if (tool === undefined) {
			throw new Error("expected fake_echo tool");
		}
		const parsedParams = JSON.parse(
			'{"q":"hello","__proto__":{"polluted":true},"background":false}',
		) as Record<string, unknown>;

		await tool.execute(
			"mcp-proto-1",
			parsedParams,
			undefined,
			undefined,
			TOOL_CONTEXT,
		);

		expect(callRecords).toHaveLength(1);
		const forwardedArgs = callRecords[0];
		if (forwardedArgs === undefined) {
			throw new Error("expected forwarded args");
		}
		expect(Object.hasOwn(forwardedArgs, "__proto__")).toBe(true);
		expect(forwardedArgs["polluted"]).toBeUndefined();
		expect(Object.getPrototypeOf(forwardedArgs)).toBe(Object.prototype);
		expect(forwardedArgs["q"]).toBe("hello");
		expect(
			Object.getOwnPropertyDescriptor(forwardedArgs, "__proto__")?.value,
		).toEqual({ polluted: true });
	});

	test("suppresses background callbacks when mcp-wrapper session_shutdown runs before background-tools", async () => {
		const pi = createExtensionApiFake();
		const eventsOrder: string[] = [];
		let rejectPending!: (error: Error) => void;
		const callPromise = new Promise<never>((_resolve, reject) => {
			rejectPending = reject;
		});

		const manager = {
			discoverServers: async () => ({
				serverToolLists: [
					{
						serverKey: "fake",
						tools: [
							{
								name: "slow",
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				],
				serverInstructions: [],
				failures: [],
			}),
			async callTool() {
				return callPromise;
			},
			async closeAll() {
				eventsOrder.push("closeAll");
				rejectPending(new Error("Connection closed"));
				await flushMcpMicrotasks();
			},
		} as unknown as Pick<
			McpClientManager,
			"discoverServers" | "callTool" | "closeAll"
		>;

		await mcpWrapper(pi, {
			readConfig: async () => ({
				kind: "valid",
				config: {
					enabled: true,
					timeouts: {
						startupSeconds: 30,
						listToolsSeconds: 15,
						callSeconds: 120,
						maxTotalSeconds: 180,
					},
					widgetLineBudget: 5,
					mcpServers: {
						fake: { type: "stdio", command: "node", args: [], env: {} },
					},
				},
			}),
			createManager: () => managerWithCleanup(manager),
		});
		await runSessionStart(pi);

		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
		// Simulate background-tools session_shutdown registered AFTER mcp-wrapper.
		pi.on("session_shutdown", () => {
			eventsOrder.push("background-tools-shutdown");
			coordinator.handleSessionShutdown();
		});

		const tool = pi.tools.find((t) => t.name === "fake_slow");
		if (tool === undefined) {
			throw new Error("expected fake_slow tool");
		}

		await tool.execute(
			"mcp-shutdown-1",
			{ background: true },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		await flushMcpMicrotasks();

		await runSessionShutdown(pi);
		await flushMcpMicrotasks();

		expect(eventsOrder).toEqual(["closeAll", "background-tools-shutdown"]);
		expect(pi.messages).toHaveLength(0);
	});

	test("suppresses background callbacks on direct session_start without session_shutdown across both load orders", async () => {
		for (const order of ["mcp-first", "coordinator-first"] as const) {
			const iterationSuiteDir = await prepareSuiteCacheDir();
			try {
				const pi = createExtensionApiFake();
				const eventsOrder: string[] = [];
				let rejectPending!: (error: Error) => void;
				let callCount = 0;

				const manager = {
					discoverServers: async () => ({
						serverToolLists: [
							{
								serverKey: "fake",
								tools: [
									{
										name: "slow",
										inputSchema: { type: "object", properties: {} },
									},
								],
							},
						],
						serverInstructions: [],
						failures: [],
					}),
					async callTool() {
						callCount += 1;
						return new Promise<never>((_resolve, reject) => {
							rejectPending = reject;
						});
					},
					async closeAll() {
						eventsOrder.push("closeAll");
						rejectPending?.(new Error("Connection closed"));
						await flushMcpMicrotasks();
					},
				} as unknown as Pick<
					McpClientManager,
					"discoverServers" | "callTool" | "closeAll"
				>;

				let coordinator: ReturnType<
					typeof getOrCreateBackgroundTaskCoordinator
				>;
				if (order === "coordinator-first") {
					coordinator = getOrCreateBackgroundTaskCoordinator(pi);
					pi.on("session_start", async () => {
						// Simulate background-tools async config read before handleSessionStart().
						await Promise.resolve();
						eventsOrder.push("bg-tools-session-start");
						coordinator.handleSessionStart();
					});
				}

				await mcpWrapper(pi, {
					readConfig: async () => ({
						kind: "valid",
						config: {
							enabled: true,
							timeouts: {
								startupSeconds: 30,
								listToolsSeconds: 15,
								callSeconds: 120,
								maxTotalSeconds: 180,
							},
							widgetLineBudget: 5,
							mcpServers: {
								fake: { type: "stdio", command: "node", args: [], env: {} },
							},
						},
					}),
					createManager: () => managerWithCleanup(manager),
				});

				if (order === "mcp-first") {
					coordinator = getOrCreateBackgroundTaskCoordinator(pi);
					pi.on("session_start", async () => {
						await Promise.resolve();
						eventsOrder.push("bg-tools-session-start");
						coordinator.handleSessionStart();
					});
				}

				await runSessionStart(pi);
				eventsOrder.length = 0;

				const tool = pi.tools.find((t) => t.name === "fake_slow");
				if (tool === undefined) {
					throw new Error("expected fake_slow tool");
				}
				await tool.execute(
					`mcp-restart-${order}`,
					{ background: true },
					undefined,
					undefined,
					TOOL_CONTEXT,
				);
				await flushMcpMicrotasks();
				expect(callCount).toBe(1);

				// Emit a direct second session_start without prior session_shutdown.
				await runSessionStart(pi);
				await flushMcpMicrotasks();

				expect(pi.messages).toHaveLength(0);
				expect(eventsOrder).toContain("closeAll");
			} finally {
				await rm(iterationSuiteDir, { recursive: true, force: true });
			}
		}
	});

	test("preserves image parts in background callback custom messages", async () => {
		const suiteDir = await prepareSuiteCacheDir();
		try {
			const pi = createExtensionApiFake();
			getOrCreateBackgroundTaskCoordinator(pi);
			const manager = {
				discoverServers: async () => ({
					serverToolLists: [
						{
							serverKey: "fake",
							tools: [
								{
									name: "render_img",
									inputSchema: { type: "object", properties: {} },
								},
							],
						},
					],
					serverInstructions: [],
					failures: [],
				}),
				callTool: async () => ({
					content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
				}),
				closeAll: async () => {},
			} as unknown as Pick<
				McpClientManager,
				"discoverServers" | "callTool" | "closeAll"
			>;

			await mcpWrapper(pi, {
				readConfig: async () => ({
					kind: "valid",
					config: {
						enabled: true,
						timeouts: {
							startupSeconds: 30,
							listToolsSeconds: 15,
							callSeconds: 120,
							maxTotalSeconds: 180,
						},
						widgetLineBudget: 5,
						mcpServers: {
							fake: { type: "stdio", command: "node", args: [], env: {} },
						},
					},
				}),
				createManager: () => managerWithCleanup(manager),
			});
			await runSessionStart(pi);

			const tool = pi.tools.find((item) => item.name === "fake_render_img");
			if (tool === undefined) {
				throw new Error("expected fake_render_img tool");
			}
			const path = `${"directory/".repeat(9)}image.png`;
			await tool.execute(
				"mcp-img-1",
				{ path, background: true },
				undefined,
				undefined,
				TOOL_CONTEXT,
			);
			await flushMcpMicrotasks();

			expect(pi.messages).toHaveLength(1);
			expect(pi.messages[0]?.details).toMatchObject({
				label: expect.stringContaining(path),
			});
			const content = pi.messages[0]?.content;
			expect(Array.isArray(content)).toBe(true);
			expect(content).toContainEqual({
				type: "image",
				data: "aGVsbG8=",
				mimeType: "image/png",
			});
		} finally {
			await rm(suiteDir, { recursive: true, force: true });
		}
	});
});
