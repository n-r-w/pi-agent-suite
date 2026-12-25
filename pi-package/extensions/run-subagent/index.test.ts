import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentToolCallOutcome,
	runToolCall,
} from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
	type AgentToolResult,
	createEventBus,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionRunner,
	initTheme,
	SessionManager,
	type SessionStartEvent,
	type Theme,
	type ToolDefinition,
	wrapRegisteredTool,
} from "@earendil-works/pi-coding-agent";
import {
	KeybindingsManager,
	type Terminal,
	type TUI,
} from "@earendil-works/pi-tui";
import { Check } from "typebox/value";
import { createPersistedSession } from "../../../test/support/persisted-session";
import { runPromptHandlers } from "../../../test/support/prompt-handlers";
import { createTempDir } from "../../../test/support/temp-dir";
import type { AgentDefinition } from "../../shared/agent-registry";
import {
	getAgentRuntimeComposition,
	SELECTED_AGENT_CONTRIBUTION_CHANGE_EVENT,
} from "../../shared/agent-runtime-composition";
import { DEFAULT_BACKGROUND_TASKS_CONFIG } from "../../shared/background-tasks/config";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL,
} from "../../shared/background-tasks/contracts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator";
import {
	CHILD_AGENT_PROCESS_ENV,
	CHILD_AGENT_PROCESS_ENV_VALUE,
} from "../../shared/child-agent-environment";
import { getKnowledgeHierarchyClient } from "../../shared/knowledge-runtime";
import {
	SUBAGENT_AGENT_FILE_ENV,
	SUBAGENT_OWNER_SESSION_ENV,
	SUBAGENT_RUNTIME_LEASE_ENV,
} from "../../shared/subagent-environment";
import { USAGE_EVENT_RECORD_CHANNEL } from "../../shared/usage-events";
import {
	isAgentAvailableForCaller,
	resolveCallerSelectedAgentId,
} from "./agent-policy";
import {
	SubagentQueryParameters,
	SubagentStartParameters,
	SubagentSteerParameters,
	SubagentWaitParameters,
} from "./contracts";
import { SubagentCoordinator } from "./coordinator";
import { renderDescriptionSections } from "./description-sections";
import type { JournalRecord, LogicalSession, OwnerIdentity } from "./domain";
import { readPrompt } from "./entry-config";
import subagents from "./index";
import type { InvocationAcceptance } from "./invocation-contracts";
import { defaultPackagePath } from "./invocation-process";
import { InvocationSupervisor } from "./invocation-supervisor";
import type { ExitTarget } from "./launch-gate";
import type { ManagementScreen } from "./management-screen/screen";
import { SessionStore, SUBAGENT_JOURNAL_CUSTOM_TYPE } from "./persistence";
import { projectionStableKey } from "./projection";
import { RuntimeFailureRecoveryTracker } from "./runtime-recovery-tracker";
import { parseWireMessage } from "./runtime-wire";
import { SessionCatalog } from "./session-catalog";
import { SessionSnapshotLoader } from "./session-snapshot-loader";
import { createToolPresentationRegistry } from "./tool-rendering";

const SUITE_DIR_ENV = "PI_AGENT_SUITE_DIR";
const DEPTH_ENV = "PI_SUBAGENT_DEPTH";
const TOOL_PATTERNS_ENV = "PI_SUBAGENT_TOOL_PATTERNS";
const AGENT_ID_ENV = "PI_SUBAGENT_AGENT_ID";
const TEST_INVOCATION_METADATA = {
	startedAtMs: 1_700_000_000_000,
	elapsedMs: 1_000,
	modelId: "openai/test-model",
	contextWindow: 128_000,
} as const;
const TEST_MODEL: Model<Api> = {
	id: "test-model",
	name: "Test model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: true,
	thinkingLevelMap: { xhigh: "xhigh", max: "max" },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

interface RegisteredToolLike {
	readonly name: string;
	readonly description: string;
	readonly parameters: unknown;
	readonly renderCall?: ToolDefinition["renderCall"];
	readonly renderResult?: ToolDefinition["renderResult"];
	execute(
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult<unknown>>;
}

/** Captures one command registration for deterministic handler invocation. */
interface RegisteredCommandLike {
	readonly name: string;
	readonly handler: (
		args: string,
		ctx: ExtensionContext,
	) => Promise<void> | void;
}

/** Captures one shortcut registration for deterministic handler invocation. */
interface RegisteredShortcutLike {
	readonly shortcut: string;
	readonly handler: (ctx: ExtensionContext) => Promise<void> | void;
}

/** Builds the narrow public extension API surface needed by entry tests. */
function createPiFake(
	options: {
		readonly appendEntry?: (customType: string, data: unknown) => void;
		readonly flags?: ReadonlyMap<string, boolean | string>;
	} = {},
): ExtensionAPI & {
	readonly appendedEntries: unknown[];
	readonly registeredFlags: string[];
	readonly commands: RegisteredCommandLike[];
	readonly messageRenderers: Array<{
		readonly customType: string;
		readonly renderer: (...args: unknown[]) => unknown;
	}>;
	readonly sentMessages: unknown[];
	readonly shortcuts: RegisteredShortcutLike[];
	readonly tools: RegisteredToolLike[];
	emit(eventName: string, event: unknown, ctx: unknown): Promise<unknown[]>;
} {
	const appendedEntries: unknown[] = [];
	const registeredFlags: string[] = [];
	const commands: RegisteredCommandLike[] = [];
	const messageRenderers: Array<{
		readonly customType: string;
		readonly renderer: (...args: unknown[]) => unknown;
	}> = [];
	const sentMessages: unknown[] = [];
	const shortcuts: RegisteredShortcutLike[] = [];
	const tools: RegisteredToolLike[] = [];
	const events = createEventBus();
	const handlers = new Map<
		string,
		Array<(event: unknown, ctx: unknown) => unknown>
	>();
	const pi = {
		appendedEntries,
		registeredFlags,
		commands,
		messageRenderers,
		sentMessages,
		shortcuts,
		tools,
		events,
		emit: async (eventName: string, event: unknown, ctx: unknown) => {
			if (eventName === "before_agent_start") {
				return [
					await runPromptHandlers(handlers.get(eventName) ?? [], event, ctx),
				];
			}
			const results: unknown[] = [];
			for (const handler of handlers.get(eventName) ?? []) {
				results.push(await handler(event, ctx));
			}
			return results;
		},
		on: (
			eventName: string,
			handler: (event: unknown, ctx: unknown) => unknown,
		) => {
			const existing = handlers.get(eventName) ?? [];
			existing.push(handler);
			handlers.set(eventName, existing);
		},
		registerTool: (tool: RegisteredToolLike) => {
			const idx = tools.findIndex((t) => t.name === tool.name);
			if (idx >= 0) {
				tools[idx] = tool;
			} else {
				tools.push(tool);
			}
		},
		registerFlag: (name: string) => registeredFlags.push(name),
		getFlag: (name: string) => options.flags?.get(name),
		registerMessageRenderer: (
			customType: string,
			renderer: (...args: unknown[]) => unknown,
		) => messageRenderers.push({ customType, renderer }),
		registerCommand: (
			name: string,
			options: Omit<RegisteredCommandLike, "name">,
		) => commands.push({ name, ...options }),
		registerShortcut: (
			shortcut: string,
			options: Omit<RegisteredShortcutLike, "shortcut">,
		) => shortcuts.push({ shortcut, ...options }),
		appendEntry: (...args: unknown[]) => {
			appendedEntries.push(args);
			const [customType, data] = args;
			if (typeof customType === "string") {
				options.appendEntry?.(customType, data);
			}
		},
		sendMessage: (...args: unknown[]) => {
			sentMessages.push(args);
		},
		getActiveTools: () => tools.map((tool) => tool.name),
		getAllTools: () =>
			tools.map((tool) => ({
				name: tool.name,
				description: "test tool",
				parameters: tool.parameters,
				sourceInfo: { source: "test", path: "test" },
			})),
		setActiveTools: () => undefined,
		getThinkingLevel: () => "medium",
		modelRegistry: {
			find: () => undefined,
			getApiKeyAndHeaders: async () => ({ ok: false, error: "missing" }),
		},
	};
	return pi as unknown as ExtensionAPI & {
		readonly appendedEntries: unknown[];
		readonly registeredFlags: string[];
		readonly commands: RegisteredCommandLike[];
		readonly messageRenderers: Array<{
			readonly customType: string;
			readonly renderer: (...args: unknown[]) => unknown;
		}>;
		readonly sentMessages: unknown[];
		readonly shortcuts: RegisteredShortcutLike[];
		readonly tools: RegisteredToolLike[];
		emit(eventName: string, event: unknown, ctx: unknown): Promise<unknown[]>;
	};
}

/** Creates one non-interactive tool context with a direct owner identity. */
function createContext(
	directory: string,
	entries: readonly unknown[] = [],
	options: {
		readonly authenticated?: boolean;
		readonly custom?: (...args: unknown[]) => Promise<unknown>;
		readonly mode?: ExtensionContext["mode"];
		readonly model?: Model<Api>;
		readonly onAuthRequest?: () => void;
		readonly onTerminalInput?: (
			handler: (data: string) => { consume?: boolean } | undefined,
		) => () => void;
		readonly providerAuth?: "resolved" | "missing" | "failing";
		readonly setWidget?: (...args: unknown[]) => void;
		readonly shutdown?: () => void;
		readonly signal?: AbortSignal;
	} = {},
): ExtensionContext {
	return {
		cwd: directory,
		mode: options.mode ?? "rpc",
		shutdown: options.shutdown ?? (() => undefined),
		hasUI: options.mode === "tui",
		model: options.model,
		signal: options.signal,
		ui: {
			custom: options.custom ?? (async () => undefined),
			getToolsExpanded: () => false,
			notify: () => undefined,
			...(options.onTerminalInput === undefined
				? {}
				: { onTerminalInput: options.onTerminalInput }),
			setStatus: () => undefined,
			setWidget: options.setWidget ?? (() => undefined),
		},
		modelRegistry: {
			find: () => options.model,
			hasConfiguredAuth: () => options.model !== undefined,
			getProviderAuth: async () => {
				if (options.providerAuth === "failing") {
					throw new Error(
						"Failed to resolve API key from shell command: false",
					);
				}
				return options.providerAuth === "missing"
					? undefined
					: { auth: { apiKey: "test-key" } };
			},
			getApiKeyAndHeaders: async () => {
				options.onAuthRequest?.();
				return options.authenticated === true
					? { ok: true as const, apiKey: "test-key" }
					: { ok: false as const, error: "missing" };
			},
		},
		sessionManager: {
			getSessionId: () => "owner-pi",
			getSessionFile: () => join(directory, "owner.jsonl"),
			getEntries: () => entries,
			getBranch: () => entries,
		},
	} as unknown as ExtensionContext;
}

/** Finds one registered tool without relying on registration order. */
function getTool(
	pi: ReturnType<typeof createPiFake>,
	name: string,
): RegisteredToolLike {
	const tool = pi.tools.find((candidate) => candidate.name === name);
	if (tool === undefined) {
		throw new Error(`tool ${name} was not registered`);
	}
	return tool;
}

/** Runs the registered start tool through Pi's real preparation, validation, and execution path. */
async function runRegisteredStartTool(
	pi: ReturnType<typeof createPiFake>,
	ctx: ExtensionContext,
	params: Parameters<typeof runToolCall>[0]["arguments"],
): Promise<AgentToolCallOutcome> {
	const tool = wrapRegisteredTool(
		{
			definition: getTool(pi, "subagent_start") as ToolDefinition,
			sourceInfo: {
				path: "<inline:cwd-fixture>",
				source: "inline",
				scope: "temporary",
				origin: "top-level",
			},
		},
		{ createToolContext: () => ctx } as unknown as ExtensionRunner,
	);
	const call = {
		type: "toolCall" as const,
		id: "cwd-validation",
		name: "subagent_start",
		arguments: params,
	};
	return runToolCall(call, {
		tools: [tool],
		context: { messages: [], tools: [tool] },
		assistantMessage: {
			role: "assistant",
			content: [call],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		},
	});
}

let suiteDir = "";
let previousSuiteDir: string | undefined;
let previousDepth: string | undefined;
let previousToolPatterns: string | undefined;
let previousAgentId: string | undefined;

beforeEach(() => {
	// The suite directory isolates config and agent discovery without modifying HOME.
	suiteDir = mkdtempSync(join(tmpdir(), "subagents-entry-"));
	mkdirSync(join(suiteDir, "agent-selection", "agents"), { recursive: true });
	previousSuiteDir = process.env[SUITE_DIR_ENV];
	previousDepth = process.env[DEPTH_ENV];
	previousToolPatterns = process.env[TOOL_PATTERNS_ENV];
	previousAgentId = process.env[AGENT_ID_ENV];
	process.env[SUITE_DIR_ENV] = suiteDir;
	delete process.env[DEPTH_ENV];
	delete process.env[TOOL_PATTERNS_ENV];
	delete process.env[AGENT_ID_ENV];
});

afterEach(() => {
	// Environment restoration keeps entry tests independent from the invoking Pi runtime.
	restoreEnvironment(SUITE_DIR_ENV, previousSuiteDir);
	restoreEnvironment(DEPTH_ENV, previousDepth);
	restoreEnvironment(TOOL_PATTERNS_ENV, previousToolPatterns);
	restoreEnvironment(AGENT_ID_ENV, previousAgentId);
	rmSync(suiteDir, { recursive: true, force: true });
});

describe("subagents entry", () => {
	test.each(
		[null, 42, true, false, [], {}].map((cwd) => ({
			cwd,
			label: JSON.stringify(cwd),
		})),
	)("rejects raw cwd $label before Pi can remove or coerce it", async ({
		cwd,
	}) => {
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ntype: subagent\ndescription: Worker\n---\nInstructions",
		);
		let spawnCalls = 0;
		let authCalls = 0;
		const spawn = spyOn(
			await import("./invocation-process"),
			"defaultSpawnProcess",
		).mockImplementation(() => {
			spawnCalls += 1;
			throw new Error("fixture process startup intercepted");
		});
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], {
			model: TEST_MODEL,
			authenticated: true,
			onAuthRequest: () => {
				authCalls += 1;
			},
		});
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const outcome = await runRegisteredStartTool(pi, ctx, {
				agentId: "Worker",
				taskName: "Inspect files",
				prompt: "work",
				cwd,
			});
			expect(outcome.isError).toBe(true);
			expect(outcome.result.content).toContainEqual(
				expect.objectContaining({
					type: "text",
					text: expect.stringContaining("[invalid_request]"),
				}),
			);
			expect(spawnCalls).toBe(0);
			expect(authCalls).toBe(0);
		} finally {
			spawn.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test.each([
		"omitted",
		"absolute",
		"relative",
		"numeric-string",
	] as const)("preserves valid %s cwd through Pi's tool pipeline", async (kind) => {
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ntype: subagent\ndescription: Worker\n---\nInstructions",
		);
		mkdirSync(join(suiteDir, "42"));
		const directories: string[] = [];
		const spawn = spyOn(
			await import("./invocation-process"),
			"defaultSpawnProcess",
		).mockImplementation((_command, _args, options) => {
			directories.push(options.cwd);
			throw new Error("fixture process startup intercepted");
		});
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], {
			model: TEST_MODEL,
			authenticated: true,
		});
		const cwd = {
			omitted: undefined,
			absolute: suiteDir,
			relative: ".",
			"numeric-string": "42",
		}[kind];
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const outcome = await runRegisteredStartTool(pi, ctx, {
				agentId: "Worker",
				taskName: "Inspect files",
				prompt: "work",
				...(cwd === undefined ? {} : { cwd }),
			});
			expect(outcome.result.content).toContainEqual(
				expect.objectContaining({
					type: "text",
					text: expect.stringContaining("fixture process startup intercepted"),
				}),
			);
			expect(directories).toEqual([
				kind === "numeric-string" ? join(suiteDir, "42") : suiteDir,
			]);
		} finally {
			spawn.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});
	test("retains the root registry snapshot for nested callers using another path to the same directory", async () => {
		const alias = join(suiteDir, "root-alias");
		symlinkSync(suiteDir, alias, "dir");
		const globalAgents = join(suiteDir, "agent-selection", "agents");
		for (const id of ["Parent", "Reviewer"]) {
			writeFileSync(
				join(globalAgents, `${id}.md`),
				`---\ntype: subagent\ndescription: ${id}\n---\nInstructions`,
			);
		}
		const parent = createPersistedSession(join(suiteDir, "parent-session"), {
			id: "parent",
			text: "seed",
		});
		const parentFile = parent.getSessionFile();
		if (parentFile === undefined) {
			throw new Error("parent session must be persisted");
		}
		const session: LogicalSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: parent.getSessionId(),
			childSessionDir: parent.getSessionDir(),
			childSessionFile: parentFile,
			agentId: "Parent",
			taskName: "Parent task",
			creationOrder: 1,
			invocationId: "parent-invocation",
			runtimeLeaseId: "parent-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
			cwd: suiteDir,
			callerCwd: alias,
		};
		const ctx = createContext(
			alias,
			[
				{
					type: "custom",
					id: "parent-journal",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
					data: { kind: "session-accepted", session },
				},
			],
			{ model: TEST_MODEL, authenticated: true },
		);
		Object.assign(ctx.modelRegistry, { find: () => undefined });
		let coordinator: SubagentCoordinator | undefined;
		const originalRegister = SubagentCoordinator.prototype.registerOwner;
		const register = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (this: SubagentCoordinator, owner) {
			coordinator = this;
			originalRegister.call(this, owner);
		});
		let spawns = 0;
		const spawn = spyOn(
			await import("./invocation-process"),
			"defaultSpawnProcess",
		).mockImplementation(() => {
			spawns += 1;
			throw new Error("fixture process startup intercepted");
		});
		const pi = createPiFake();
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const projectAgents = join(suiteDir, ".pi", "agents");
			mkdirSync(projectAgents, { recursive: true });
			writeFileSync(
				join(projectAgents, "Reviewer.md"),
				"---\ntype: subagent\ndescription: Changed reviewer\nmodel:\n  id: openai/unavailable-model\n---\nInstructions",
			);
			if (coordinator === undefined) {
				throw new Error("root coordinator was not registered");
			}
			await expect(
				coordinator.start(
					{
						ownerPiSessionId: parent.getSessionId(),
						ownerSessionFile: parentFile,
					},
					{ agentId: "Reviewer", taskName: "Review files", prompt: "review" },
				),
			).rejects.toThrow("fixture process startup intercepted");
			expect(spawns).toBe(1);
		} finally {
			register.mockRestore();
			spawn.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});
	test.each([
		false,
		true,
	])("launches nested project agents with the immediate caller's definition and directory, global override %s", async (globalOverride) => {
		if (globalOverride) {
			writeFileSync(
				join(suiteDir, "agent-selection", "agents", "LocalReviewer.md"),
				"---\ntype: subagent\ndescription: Global reviewer\nmodel:\n  id: openai/global-model\n---\nReview instructions",
			);
		}
		const project = join(suiteDir, "other-project");
		const projectAgents = join(project, ".pi", "agents");
		mkdirSync(projectAgents, { recursive: true });
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Parent.md"),
			"---\ntype: subagent\ndescription: Parent\nagents: []\n---\nParent instructions",
		);
		writeFileSync(
			join(projectAgents, "Parent.md"),
			"---\ntype: subagent\ndescription: Project parent\nagents: [LocalReviewer]\n---\nParent instructions",
		);
		writeFileSync(
			join(projectAgents, "LocalReviewer.md"),
			"---\ntype: subagent\ndescription: Project reviewer\nmodel:\n  id: openai/project-model\n  thinking: low\n---\nReview instructions",
		);
		const parent = createPersistedSession(join(suiteDir, "parent-session"), {
			id: "parent",
			text: "seed",
		});
		const parentFile = parent.getSessionFile();
		if (parentFile === undefined) {
			throw new Error("parent session must be persisted");
		}
		const session: LogicalSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: parent.getSessionId(),
			childSessionDir: parent.getSessionDir(),
			childSessionFile: parentFile,
			agentId: "Parent",
			taskName: "Parent task",
			creationOrder: 1,
			invocationId: "parent-invocation",
			runtimeLeaseId: "parent-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
			cwd: project,
			callerCwd: suiteDir,
		};
		const ctx = createContext(
			suiteDir,
			[
				{
					type: "custom",
					id: "parent-journal",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
					data: { kind: "session-accepted", session },
				},
			],
			{ model: TEST_MODEL, authenticated: true },
		);
		Object.assign(ctx.modelRegistry, {
			find: (provider: string, id: string) =>
				provider === "openai" && id === "project-model"
					? { ...TEST_MODEL, id: "project-model" }
					: undefined,
		});
		let coordinator: SubagentCoordinator | undefined;
		const originalRegister = SubagentCoordinator.prototype.registerOwner;
		const register = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (this: SubagentCoordinator, owner) {
			coordinator = this;
			originalRegister.call(this, owner);
		});
		const spawns: { args: readonly string[]; cwd: string }[] = [];
		const spawn = spyOn(
			await import("./invocation-process"),
			"defaultSpawnProcess",
		).mockImplementation((_command, args, options) => {
			spawns.push({ args, cwd: options.cwd });
			throw new Error("fixture process startup intercepted");
		});
		const pi = createPiFake();
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			if (coordinator === undefined) {
				throw new Error("root coordinator was not registered");
			}
			await expect(
				coordinator.start(
					{
						ownerPiSessionId: parent.getSessionId(),
						ownerSessionFile: parentFile,
					},
					{
						agentId: "LocalReviewer",
						taskName: "Review files",
						prompt: "review",
					},
				),
			).rejects.toThrow("fixture process startup intercepted");
			expect(spawns).toHaveLength(1);
			expect(spawns[0]?.cwd).toBe(project);
			const args = spawns[0]?.args ?? [];
			expect(args[args.indexOf("--model") + 1]).toBe("openai/project-model");
			expect(args[args.indexOf("--thinking") + 1]).toBe("low");
			writeFileSync(
				join(projectAgents, "Parent.md"),
				"---\ntype: subagent\ndescription: Restricted project parent\nagents: []\n---\nParent instructions",
			);
			await expect(
				coordinator.start(
					{
						ownerPiSessionId: parent.getSessionId(),
						ownerSessionFile: parentFile,
					},
					{
						agentId: "LocalReviewer",
						taskName: "Review files",
						prompt: "review",
					},
				),
			).rejects.toThrow("agent_unavailable");
			expect(spawns).toHaveLength(1);
			rmSync(project, { recursive: true });
			await expect(
				coordinator.start(
					{
						ownerPiSessionId: parent.getSessionId(),
						ownerSessionFile: parentFile,
					},
					{
						agentId: "LocalReviewer",
						taskName: "Review files",
						prompt: "review",
					},
				),
			).rejects.toThrow(project);
			expect(spawns).toHaveLength(1);
		} finally {
			register.mockRestore();
			spawn.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});
	test.each([
		{ mode: "all", expected: [] },
		{ mode: "none", expected: ["--no-extensions"] },
		{
			mode: "explicit",
			expected: ["--no-extensions", "-e", "builtin:codemode"],
		},
	])("starts children with the configured $mode extension selection", async ({
		mode,
		expected,
	}) => {
		writeFileSync(
			join(suiteDir, "agent-selection", "config.json"),
			JSON.stringify({
				subagents: {
					extensions: {
						mode,
						...(mode === "explicit" ? { include: ["builtin:codemode"] } : {}),
					},
				},
			}),
		);
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Helper.md"),
			"---\ndescription: Helper\ntype: subagent\n---\nFixture",
		);
		const spawnedArgs: string[][] = [];
		const spawn = spyOn(
			await import("./invocation-process"),
			"defaultSpawnProcess",
		).mockImplementation((_command, args) => {
			spawnedArgs.push([...args]);
			throw new Error("fixture process startup intercepted");
		});
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], {
			model: TEST_MODEL,
			authenticated: true,
		});
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			await expect(
				getTool(pi, "subagent_start").execute(
					"extension-start",
					{ agentId: "Helper", taskName: "Fixture", prompt: "fixture" },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toThrow("fixture process startup intercepted");
			const args = spawnedArgs[0] ?? [];
			expect(args.slice(0, args.indexOf("--session-dir"))).toEqual([
				"--mode",
				"rpc",
				...expected,
				"-e",
				defaultPackagePath(),
			]);
			expect(spawnedArgs).toHaveLength(1);
		} finally {
			spawn.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("rejects invalid agent-selection extension settings during loading", async () => {
		writeFileSync(
			join(suiteDir, "agent-selection", "config.json"),
			JSON.stringify({ subagents: { extensions: { mode: "unknown" } } }),
		);
		await expect(subagents(createPiFake())).rejects.toThrow(
			"agent-selection/config.json",
		);
	});

	test("rejects invalid shared child startup configuration during extension loading", async () => {
		// Purpose: child launchers must fail before tool use when their shared recovery policy is invalid.
		// Input and expected output: an unsupported child-startup key rejects the extension factory.
		// Edge case: the ordinary subagents configuration and agent catalog remain valid.
		// Dependencies: the production extension entry and an isolated suite configuration file.
		const childStartupDirectory = join(suiteDir, "child-startup");
		mkdirSync(childStartupDirectory, { recursive: true });
		writeFileSync(
			join(childStartupDirectory, "config.json"),
			JSON.stringify({ unsupported: true }),
			"utf8",
		);

		await expect(subagents(createPiFake())).rejects.toThrow(
			"configuration contains unsupported keys",
		);
	});

	test("rejects structurally invalid subagent requests", async () => {
		// Purpose: structural request violations must fail before semantic agent checks.
		// Input and expected output: whitespace-only subagent_start.prompt fails with invalid_request and no normal outcome.
		// Edge case: the requested agent is also unavailable, but structural precedence still wins.
		// Dependencies: registered production entry tool and isolated config/agent state.
		const pi = createPiFake();
		await subagents(pi);
		let result: AgentToolResult<unknown> | undefined;
		try {
			result = await getTool(pi, "subagent_start").execute(
				"start-1",
				{
					agentId: "MissingAgent",
					taskName: "Trace runtime",
					prompt: " \n\t ",
				},
				undefined,
				undefined,
				createContext(suiteDir),
			);
		} catch (error) {
			result = {
				content: [],
				details: readFailureDetails(error),
			};
		}

		expect({ details: result?.details, outcome: readOutcome(result) }).toEqual({
			details: {
				code: "invalid_request",
				message: "subagent_start request fields are invalid",
			},
			outcome: undefined,
		});
	});

	test("queries a worker-owned branch while invoking the model only in the worker", async () => {
		// Purpose: a worker caller must retrieve saved branch data through process IPC and execute the auxiliary model locally.
		// Input and expected output: one query_branch response produces answer-only tool content from the worker completion fake.
		// Edge case: the IPC payload contains the session ID but excludes the question, model, credentials, prompt, answer, usage, and cost.
		// Dependencies: production worker bridge, process IPC fake, and caller-local completion fake.
		const previousRuntimeLease = process.env[SUBAGENT_RUNTIME_LEASE_ENV];
		const previousOwnerSession = process.env[SUBAGENT_OWNER_SESSION_ENV];
		const previousSend = process.send;
		const previousConnectedDescriptor = Object.getOwnPropertyDescriptor(
			process,
			"connected",
		);
		const initialMessageListeners = process.listeners("message");
		const ipcMessages: unknown[] = [];
		const modelContexts: Context[] = [];
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], {
			authenticated: true,
			model: TEST_MODEL,
		});
		process.env[SUBAGENT_RUNTIME_LEASE_ENV] = "worker-query-lease";
		process.env[SUBAGENT_OWNER_SESSION_ENV] = "owner-pi";
		Object.defineProperty(process, "connected", {
			configurable: true,
			enumerable: true,
			value: true,
			writable: true,
		});
		Reflect.set(
			process,
			"send",
			(message: unknown, callback?: (error: Error | null) => void): boolean => {
				ipcMessages.push(message);
				callback?.(null);
				return true;
			},
		);

		try {
			await subagents(pi, {
				completeSimple: async (_model, context) => {
					modelContexts.push(context);
					return {
						role: "assistant",
						content: [{ type: "text", text: "worker answer" }],
						api: TEST_MODEL.api,
						provider: TEST_MODEL.provider,
						model: TEST_MODEL.id,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								total: 0,
							},
						},
						stopReason: "stop",
						timestamp: 1,
					};
				},
			});
			await pi.emit("session_start", { type: "session_start" }, ctx);
			expect(getKnowledgeHierarchyClient(pi)).toBeDefined();
			const pending = getTool(pi, "subagent_query").execute(
				"worker-query",
				{ sessionId: 4, question: "What happened?" },
				undefined,
				undefined,
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const requestMessage = ipcMessages.find(
				(value) =>
					typeof value === "object" &&
					value !== null &&
					Reflect.get(value, "kind") === "subagents-request" &&
					Reflect.get(Reflect.get(value, "request"), "operation") ===
						"query_branch",
			);
			if (typeof requestMessage !== "object" || requestMessage === null) {
				throw new Error("worker query did not send a branch request");
			}
			const request = Reflect.get(requestMessage, "request");
			process.emit("message", {
				kind: "subagents-response",
				source: "root",
				runtimeLeaseId: "worker-query-lease",
				requestId: Reflect.get(request, "requestId"),
				succeeded: true,
				result: {
					kind: "ok",
					branch: [
						{
							type: "message",
							id: "worker-entry",
							parentId: null,
							timestamp: "2026-07-29T00:00:00.000Z",
							message: {
								role: "user",
								content: "worker saved context",
								timestamp: 1,
							},
						},
					],
				},
			});
			const result = await pending;

			expect(result.content).toEqual([{ type: "text", text: "worker answer" }]);
			expect(Reflect.get(request, "payload")).toEqual({ sessionId: 4 });
			expect(JSON.stringify(modelContexts[0]?.messages)).toContain(
				"worker saved context",
			);
			expect(modelContexts[0]?.messages.at(-1)).toMatchObject({
				role: "user",
				content: "<question>\nWhat happened?\n</question>",
			});
		} finally {
			for (const listener of process.listeners("message")) {
				if (!initialMessageListeners.includes(listener)) {
					process.removeListener("message", listener);
				}
			}
			Reflect.set(process, "send", previousSend);
			if (previousConnectedDescriptor !== undefined) {
				Object.defineProperty(
					process,
					"connected",
					previousConnectedDescriptor,
				);
			}
			restoreEnvironment(SUBAGENT_RUNTIME_LEASE_ENV, previousRuntimeLease);
			restoreEnvironment(SUBAGENT_OWNER_SESSION_ENV, previousOwnerSession);
		}
	});

	test("rejects malformed worker persistence commands before writes", async () => {
		// Purpose: append_journal and append_history must validate complete nested payloads before active-writer access.
		// Input and expected output: extra record and feedback keys receive no worker response and produce zero Pi persistence calls.
		// Edge case: both root commands have exact outer IPC envelopes and target the active worker lease and owner.
		// Dependencies: production worker bridge, worker command handler, journal and feedback parsers, and active Pi writer.
		// Arrange.
		const previousRuntimeLease = process.env[SUBAGENT_RUNTIME_LEASE_ENV];
		const previousOwnerSession = process.env[SUBAGENT_OWNER_SESSION_ENV];
		const previousSend = process.send;
		const previousConnectedDescriptor = Object.getOwnPropertyDescriptor(
			process,
			"connected",
		);
		const initialMessageListeners = process.listeners("message");
		const ipcMessages: unknown[] = [];
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		const session = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: "child-pi",
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, "child.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Trace worker command",
			creationOrder: 1,
			invocationId: "invocation-1",
			runtimeLeaseId: "child-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active",
		} satisfies LogicalSession;
		const feedback = {
			feedbackId: "feedback-1",
			invocationId: session.invocationId,
			sessionKey: session.key,
			status: "success",
			output: "done",
		};
		process.env[SUBAGENT_RUNTIME_LEASE_ENV] = "worker-lease";
		process.env[SUBAGENT_OWNER_SESSION_ENV] = "owner-pi";
		Object.defineProperty(process, "connected", {
			configurable: true,
			enumerable: true,
			value: true,
			writable: true,
		});
		Reflect.set(
			process,
			"send",
			(message: unknown, callback?: (error: Error | null) => void): boolean => {
				ipcMessages.push(message);
				callback?.(null);
				return true;
			},
		);

		// Act.
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			for (const request of [
				{
					requestId: "append-journal",
					operation: "append_journal",
					payload: {
						kind: "session-accepted",
						session,
						extra: true,
					},
				},
				{
					requestId: "append-history",
					operation: "append_history",
					payload: { ...feedback, extra: true },
				},
			] as const) {
				process.emit("message", {
					kind: "subagents-request",
					source: "root",
					request: {
						requestId: request.requestId,
						runtimeLeaseId: "worker-lease",
						ownerPiSessionId: "owner-pi",
						operation: request.operation,
						payload: request.payload,
					},
				});
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
		} finally {
			for (const listener of process.listeners("message")) {
				if (!initialMessageListeners.includes(listener)) {
					process.removeListener("message", listener);
				}
			}
			Reflect.set(process, "send", previousSend);
			if (previousConnectedDescriptor !== undefined) {
				Object.defineProperty(
					process,
					"connected",
					previousConnectedDescriptor,
				);
			}
			restoreEnvironment(SUBAGENT_RUNTIME_LEASE_ENV, previousRuntimeLease);
			restoreEnvironment(SUBAGENT_OWNER_SESSION_ENV, previousOwnerSession);
		}

		// Assert.
		const responses = ipcMessages
			.filter(
				(value): value is object =>
					typeof value === "object" &&
					value !== null &&
					Reflect.get(value, "kind") === "subagents-response",
			)
			.map((value) => ({
				requestId: Reflect.get(value, "requestId"),
				succeeded: Reflect.get(value, "succeeded"),
			}))
			.sort((left, right) =>
				String(left.requestId).localeCompare(String(right.requestId)),
			);
		expect({
			responses,
			journalWrites: pi.appendedEntries.length,
			historyWrites: pi.sentMessages.length,
		}).toEqual({
			responses: [],
			journalWrites: 0,
			historyWrites: 0,
		});
	});

	test("cancels registered nested waits through one correlated bridge request", async () => {
		// Purpose: Pi abort in a worker must cancel the root wait through the existing bridge before the nested tool rejects.
		// Input and expected output: abort emits one exact cancel_wait request; root responses clear both correlations and the tool rejects with the original Pi reason.
		// Edge case: the cancellation request targets the original request ID and tool call while using its own bridge correlation.
		// Dependencies: registered production worker tool, AbortController, process IPC fake, and exact runtime response parsing.
		const previousRuntimeLease = process.env[SUBAGENT_RUNTIME_LEASE_ENV];
		const previousOwnerSession = process.env[SUBAGENT_OWNER_SESSION_ENV];
		const previousSend = process.send;
		const previousConnectedDescriptor = Object.getOwnPropertyDescriptor(
			process,
			"connected",
		);
		const initialMessageListeners = process.listeners("message");
		const ipcMessages: unknown[] = [];
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		process.env[SUBAGENT_RUNTIME_LEASE_ENV] = "nested-abort-lease";
		process.env[SUBAGENT_OWNER_SESSION_ENV] = "owner-pi";
		Object.defineProperty(process, "connected", {
			configurable: true,
			enumerable: true,
			value: true,
			writable: true,
		});
		Reflect.set(
			process,
			"send",
			(message: unknown, callback?: (error: Error | null) => void): boolean => {
				ipcMessages.push(message);
				callback?.(null);
				return true;
			},
		);

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const controller = new AbortController();
			const reason = new Error("cancel nested wait");
			const pending = getTool(pi, "subagent_wait")
				.execute(
					"nested-abort-tool",
					{ sessionIds: [1], timeout: 3600 },
					controller.signal,
					undefined,
					ctx,
				)
				.then(() => "normal")
				.catch((error: unknown) => error);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const originalEnvelope = ipcMessages.find((message) => {
				const request =
					typeof message === "object" && message !== null
						? Reflect.get(message, "request")
						: undefined;
				return (
					typeof request === "object" &&
					request !== null &&
					Reflect.get(request, "operation") === "agent_operation"
				);
			});
			const originalRequest =
				typeof originalEnvelope === "object" && originalEnvelope !== null
					? Reflect.get(originalEnvelope, "request")
					: undefined;
			const originalRequestId =
				typeof originalRequest === "object" && originalRequest !== null
					? Reflect.get(originalRequest, "requestId")
					: undefined;
			if (typeof originalRequestId !== "string") {
				throw new Error("nested wait request correlation was not emitted");
			}

			controller.abort(reason);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const cancelEnvelopes = ipcMessages.filter((message) => {
				const request =
					typeof message === "object" && message !== null
						? Reflect.get(message, "request")
						: undefined;
				return (
					typeof request === "object" &&
					request !== null &&
					Reflect.get(request, "operation") === "cancel_wait"
				);
			});
			const cancelEnvelope = cancelEnvelopes[0];
			const cancelRequest =
				typeof cancelEnvelope === "object" && cancelEnvelope !== null
					? Reflect.get(cancelEnvelope, "request")
					: undefined;
			const cancelRequestId =
				typeof cancelRequest === "object" && cancelRequest !== null
					? Reflect.get(cancelRequest, "requestId")
					: undefined;

			process.emit("message", {
				kind: "subagents-response",
				source: "root",
				runtimeLeaseId: "nested-abort-lease",
				requestId: originalRequestId,
				succeeded: false,
				error: "nested wait cancelled",
			});
			if (typeof cancelRequestId === "string") {
				process.emit("message", {
					kind: "subagents-response",
					source: "root",
					runtimeLeaseId: "nested-abort-lease",
					requestId: cancelRequestId,
					succeeded: true,
					result: { acknowledged: true },
				});
			}
			const outcome = await pending;
			await new Promise((resolve) => setTimeout(resolve, 0));
			const settledRequestIds = ipcMessages.flatMap((message) => {
				if (
					typeof message !== "object" ||
					message === null ||
					Reflect.get(message, "kind") !== "subagents-settled"
				) {
					return [];
				}
				return [Reflect.get(message, "requestId")];
			});

			expect({
				cancelCount: cancelEnvelopes.length,
				cancelPayload:
					typeof cancelRequest === "object" && cancelRequest !== null
						? Reflect.get(cancelRequest, "payload")
						: undefined,
				originalReason: outcome === reason,
				settlementCount: settledRequestIds.length,
				originalSettled: settledRequestIds.includes(originalRequestId),
				cancellationSettled:
					typeof cancelRequestId === "string" &&
					settledRequestIds.includes(cancelRequestId),
			}).toEqual({
				cancelCount: 1,
				cancelPayload: {
					waitRequestId: originalRequestId,
					waitToolCallId: "nested-abort-tool",
				},
				originalReason: true,
				settlementCount: 2,
				originalSettled: true,
				cancellationSettled: true,
			});
		} finally {
			for (const listener of process.listeners("message")) {
				if (!initialMessageListeners.includes(listener)) {
					process.removeListener("message", listener);
				}
			}
			Reflect.set(process, "send", previousSend);
			if (previousConnectedDescriptor !== undefined) {
				Object.defineProperty(
					process,
					"connected",
					previousConnectedDescriptor,
				);
			}
			restoreEnvironment(SUBAGENT_RUNTIME_LEASE_ENV, previousRuntimeLease);
			restoreEnvironment(SUBAGENT_OWNER_SESSION_ENV, previousOwnerSession);
		}
	});

	test("forwards nested start and steer cancellation through exact bridge correlations", async () => {
		// Purpose: nested cancellation must distinguish cancellation-winning work from an already dispatched active steer.
		// Input and expected output: start cancellation propagates its local reason, while dispatched steer awaits and returns the root acceptance.
		// Edge case: both outcomes settle the original and cancellation correlations exactly once.
		// Dependencies: registered production worker tools, process IPC fake, AbortController, and runtime wire parsing.
		const previousRuntimeLease = process.env[SUBAGENT_RUNTIME_LEASE_ENV];
		const previousOwnerSession = process.env[SUBAGENT_OWNER_SESSION_ENV];
		const previousSend = process.send;
		const previousConnectedDescriptor = Object.getOwnPropertyDescriptor(
			process,
			"connected",
		);
		const initialMessageListeners = process.listeners("message");
		const ipcMessages: unknown[] = [];
		process.env[SUBAGENT_RUNTIME_LEASE_ENV] = "nested-operation-lease";
		process.env[SUBAGENT_OWNER_SESSION_ENV] = "owner-pi";
		Object.defineProperty(process, "connected", {
			configurable: true,
			enumerable: true,
			value: true,
			writable: true,
		});
		Reflect.set(
			process,
			"send",
			(message: unknown, callback?: (error: Error | null) => void): boolean => {
				ipcMessages.push(message);
				callback?.(null);
				return true;
			},
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		const scenarios = [
			{
				toolName: "subagent_start",
				params: {
					agentId: "SubAgentCoder",
					taskName: "Cancel nested start",
					prompt: "work",
				},
				cancellationWon: true,
				rootResult: {
					kind: "failed",
					failure: {
						code: "start_failed",
						message: "root operation cancelled",
					},
				},
			},
			{
				toolName: "subagent_steer",
				params: { sessionId: 1, prompt: "apply once" },
				cancellationWon: false,
				rootResult: {
					kind: "ok",
					result: { outcome: "accepted", sessionId: 1 },
				},
			},
		] as const;

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const observations: Array<{
				readonly toolName: string;
				readonly cancelCount: number;
				readonly exactPayload: boolean;
				readonly originalReason: boolean;
				readonly accepted: boolean;
				readonly settlementCount: number;
			}> = [];
			for (const [index, scenario] of scenarios.entries()) {
				const messageStart = ipcMessages.length;
				const toolCallId = `nested-operation-${index}`;
				const controller = new AbortController();
				const reason = new Error(`cancel ${scenario.toolName}`);
				const pending = getTool(pi, scenario.toolName)
					.execute(
						toolCallId,
						scenario.params,
						controller.signal,
						undefined,
						ctx,
					)
					.catch((error: unknown) => error);
				await new Promise((resolve) => setTimeout(resolve, 0));
				const operationEnvelope = ipcMessages
					.slice(messageStart)
					.find((message) => {
						const request =
							typeof message === "object" && message !== null
								? Reflect.get(message, "request")
								: undefined;
						return (
							typeof request === "object" &&
							request !== null &&
							Reflect.get(request, "operation") === "agent_operation"
						);
					});
				const operationRequest =
					typeof operationEnvelope === "object" && operationEnvelope !== null
						? Reflect.get(operationEnvelope, "request")
						: undefined;
				const operationRequestId =
					typeof operationRequest === "object" && operationRequest !== null
						? Reflect.get(operationRequest, "requestId")
						: undefined;
				if (typeof operationRequestId !== "string") {
					throw new Error("nested operation correlation was not emitted");
				}

				controller.abort(reason);
				await new Promise((resolve) => setTimeout(resolve, 0));
				const cancellationEnvelopes = ipcMessages
					.slice(messageStart)
					.filter((message) => {
						const request =
							typeof message === "object" && message !== null
								? Reflect.get(message, "request")
								: undefined;
						return (
							typeof request === "object" &&
							request !== null &&
							Reflect.get(request, "operation") === "cancel_operation"
						);
					});
				const cancellationEnvelope = cancellationEnvelopes[0];
				const cancellationRequest =
					typeof cancellationEnvelope === "object" &&
					cancellationEnvelope !== null
						? Reflect.get(cancellationEnvelope, "request")
						: undefined;
				const cancellationRequestId =
					typeof cancellationRequest === "object" &&
					cancellationRequest !== null
						? Reflect.get(cancellationRequest, "requestId")
						: undefined;
				if (typeof cancellationRequestId === "string") {
					process.emit("message", {
						kind: "subagents-response",
						source: "root",
						runtimeLeaseId: "nested-operation-lease",
						requestId: cancellationRequestId,
						succeeded: true,
						result: {
							acknowledged: true,
							cancellationWon: scenario.cancellationWon,
						},
					});
				}
				process.emit("message", {
					kind: "subagents-response",
					source: "root",
					runtimeLeaseId: "nested-operation-lease",
					requestId: operationRequestId,
					succeeded: true,
					result: scenario.rootResult,
				});
				const outcome = await pending;
				await new Promise((resolve) => setTimeout(resolve, 0));
				const settledRequestIds = ipcMessages
					.slice(messageStart)
					.flatMap((message) =>
						typeof message === "object" &&
						message !== null &&
						Reflect.get(message, "kind") === "subagents-settled"
							? [Reflect.get(message, "requestId")]
							: [],
					);
				const payload =
					typeof cancellationRequest === "object" &&
					cancellationRequest !== null
						? Reflect.get(cancellationRequest, "payload")
						: undefined;
				observations.push({
					toolName: scenario.toolName,
					cancelCount: cancellationEnvelopes.length,
					exactPayload:
						typeof payload === "object" &&
						payload !== null &&
						Reflect.get(payload, "operationRequestId") === operationRequestId &&
						Reflect.get(payload, "operationToolCallId") === toolCallId,
					originalReason: outcome === reason,
					accepted:
						typeof outcome === "object" &&
						outcome !== null &&
						typeof Reflect.get(outcome, "details") === "object" &&
						Reflect.get(Reflect.get(outcome, "details"), "outcome") ===
							"accepted",
					settlementCount: settledRequestIds.length,
				});
			}

			expect(observations).toEqual([
				{
					toolName: "subagent_start",
					cancelCount: 1,
					exactPayload: true,
					originalReason: true,
					accepted: false,
					settlementCount: 2,
				},
				{
					toolName: "subagent_steer",
					cancelCount: 1,
					exactPayload: true,
					originalReason: false,
					accepted: true,
					settlementCount: 2,
				},
			]);
		} finally {
			for (const listener of process.listeners("message")) {
				if (!initialMessageListeners.includes(listener)) {
					process.removeListener("message", listener);
				}
			}
			Reflect.set(process, "send", previousSend);
			if (previousConnectedDescriptor !== undefined) {
				Object.defineProperty(
					process,
					"connected",
					previousConnectedDescriptor,
				);
			}
			restoreEnvironment(SUBAGENT_RUNTIME_LEASE_ENV, previousRuntimeLease);
			restoreEnvironment(SUBAGENT_OWNER_SESSION_ENV, previousOwnerSession);
		}
	});

	test("registers the permitted subagent tools and one semantic feedback renderer", async () => {
		// Purpose: normal rendering and management replay must use the exact approved subagent tool and feedback renderer references.
		// Input and expected output: start, steer, wait, query, and one subagents-feedback renderer register once; management resolves the same tool renderer functions.
		// Edge case: static management presentation remains available before any session starts.
		// Dependencies: production entry registration and shared event-bus presentation registry.
		const pi = createPiFake();
		await subagents(pi);
		const registry = createToolPresentationRegistry("/tmp", pi.events);

		expect({
			tools: pi.tools.map((tool) => tool.name).sort(),
			messageRenderers: pi.messageRenderers.map(
				(renderer) => renderer.customType,
			),
			sharedToolRenderers: pi.tools.map((tool) => {
				const resolved = registry.resolve(tool.name).definition;
				return {
					name: tool.name,
					call: resolved?.renderCall === tool.renderCall,
					result: resolved?.renderResult === tool.renderResult,
				};
			}),
		}).toEqual({
			tools: [
				"subagent_query",
				"subagent_start",
				"subagent_steer",
				"subagent_wait",
			],
			messageRenderers: ["subagents-feedback"],
			sharedToolRenderers: [
				{ name: "subagent_start", call: true, result: true },
				{ name: "subagent_steer", call: true, result: true },
				{ name: "subagent_wait", call: true, result: true },
				{ name: "subagent_query", call: true, result: true },
			],
		});
	});

	test("queries one root-owned saved child without invoking the child", async () => {
		// Purpose: a root caller must load one direct child's saved branch and run the auxiliary model in the calling Pi process.
		// Input and expected output: reconstructed ownership plus a saved child message produce answer-only tool content, elapsed presentation details, and caller cost attribution.
		// Edge case: the model receives no tools, while no invocation supervisor method is called.
		// Dependencies: public persisted SessionManager fixtures, production reconstruction, and one injected completion fake.
		const child = createPersistedSession(join(suiteDir, "query-child"), {
			id: "query-child-pi",
			text: "saved child context",
		});
		const childFile = child.getSessionFile();
		if (childFile === undefined) {
			throw new Error("query child SessionManager did not create a file");
		}
		const parent = createPersistedSession(join(suiteDir, "query-parent"), {
			id: "owner-pi",
			text: "parent context",
		});
		const session = {
			key: { ownerPiSessionId: parent.getSessionId(), ownerLocalSessionId: 1 },
			childPiSessionId: child.getSessionId(),
			childSessionDir: child.getSessionDir(),
			childSessionFile: childFile,
			agentId: "SubAgentCoder",
			taskName: "Saved query child",
			creationOrder: 1,
			invocationId: "query-invocation",
			runtimeLeaseId: "query-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active" as const,
		};
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session,
		} satisfies JournalRecord);
		const calls: Array<{
			readonly context: Context;
			readonly options: SimpleStreamOptions | undefined;
		}> = [];
		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "saved answer" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0.2,
				},
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const pi = createPiFake();
		const ctx = {
			...createContext(suiteDir, [], {
				mode: "tui",
				authenticated: true,
				model: TEST_MODEL,
			}),
			sessionManager: parent,
		} as ExtensionContext;
		const usageRequests: unknown[] = [];
		pi.events.on(USAGE_EVENT_RECORD_CHANNEL, (request) => {
			usageRequests.push(request);
		});
		const startSpy = spyOn(InvocationSupervisor.prototype, "start");
		const continueSpy = spyOn(InvocationSupervisor.prototype, "continue");
		try {
			await subagents(pi, {
				completeSimple: async (_model, context, options) => {
					calls.push({ context, options });
					return response;
				},
			});
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const result = await getTool(pi, "subagent_query").execute(
				"query-root",
				{ sessionId: 1, question: "What happened?" },
				undefined,
				undefined,
				ctx,
			);

			expect(result.content).toEqual([{ type: "text", text: "saved answer" }]);
			expect(result.details).toMatchObject({ answer: "saved answer" });
			const elapsedMs = Reflect.get(result.details as object, "elapsedMs");
			expect(typeof elapsedMs).toBe("number");
			expect(elapsedMs).toBeGreaterThanOrEqual(0);
			expect(JSON.stringify(calls[0]?.context.messages)).toContain(
				"saved child context",
			);
			expect(calls[0]?.context.tools).toEqual([]);
			expect(usageRequests).toHaveLength(1);
			expect(usageRequests[0]).toMatchObject({
				source: "subagent-query",
				message: response,
			});
			expect(startSpy).not.toHaveBeenCalled();
			expect(continueSpy).not.toHaveBeenCalled();
		} finally {
			startSpy.mockRestore();
			continueSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("preserves unknown query diagnostics and Pi cancellation", async () => {
		// Purpose: the registered query boundary must preserve safe unknown diagnostics while leaving Pi cancellation outside failed-tool results.
		// Input and expected output: an unknown branch-load error returns query_failed with cleaned text, while a pre-aborted query rejects with the exact Pi reason.
		// Edge case: both calls use the same saved child and neither invokes the auxiliary model.
		// Dependencies: persisted root ownership, production query registration, a one-call snapshot-loader failure, and AbortController.
		const child = createPersistedSession(join(suiteDir, "query-error-child"), {
			id: "query-error-child-pi",
			text: "saved child context",
		});
		const childFile = child.getSessionFile();
		if (childFile === undefined) {
			throw new Error("query error child did not create a session file");
		}
		const parent = createPersistedSession(
			join(suiteDir, "query-error-parent"),
			{
				id: "owner-pi",
				text: "parent context",
			},
		);
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: {
				key: {
					ownerPiSessionId: parent.getSessionId(),
					ownerLocalSessionId: 1,
				},
				childPiSessionId: child.getSessionId(),
				childSessionDir: child.getSessionDir(),
				childSessionFile: childFile,
				agentId: "SubAgentCoder",
				taskName: "Query error child",
				creationOrder: 1,
				invocationId: "query-error-invocation",
				runtimeLeaseId: "query-error-lease",
				invocationMetadata: TEST_INVOCATION_METADATA,
				state: "active",
			},
		} satisfies JournalRecord);
		const pi = createPiFake();
		const ctx = {
			...createContext(suiteDir, [], {
				mode: "tui",
				authenticated: true,
				model: TEST_MODEL,
			}),
			sessionManager: parent,
		} as ExtensionContext;
		const snapshotLoad = spyOn(SessionSnapshotLoader.prototype, "load");
		snapshotLoad.mockImplementationOnce(async () => {
			throw new Error("query\u001b[31m failed\u001b[0m\n\u202e safely");
		});
		try {
			await subagents(pi, {
				completeSimple: async () => {
					throw new Error("query completion must not run");
				},
			});
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const queryTool = getTool(pi, "subagent_query");
			const failure = await queryTool
				.execute(
					"query-failure",
					{ sessionId: 1, question: "What failed?" },
					undefined,
					undefined,
					ctx,
				)
				.then(
					() => undefined,
					(error: unknown) => readFailureDetails(error),
				);

			const controller = new AbortController();
			const cancellationReason = new Error("cancel registered query");
			controller.abort(cancellationReason);
			const cancellation = queryTool.execute(
				"query-cancelled",
				{ sessionId: 1, question: "Do not answer" },
				controller.signal,
				undefined,
				ctx,
			);

			expect(failure).toEqual({
				code: "query_failed",
				message: "query failed safely",
			});
			await expect(cancellation).rejects.toBe(cancellationReason);
		} finally {
			snapshotLoad.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("keeps accepted presentation evidence out of model-visible tool JSON", async () => {
		// Purpose: accepted root execution must persist replayable presentation details without changing the model result contract.
		// Input and expected output: one accepted start returns exact public JSON plus agent, task, model, and thinking in non-model-visible details.
		// Edge case: presentation evidence does not create an extra durable journal record.
		// Dependencies: production root registration, coordinator publication, and controlled invocation acceptance.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Allowed.md"),
			[
				"---",
				"description: Allowed",
				"type: subagent",
				"---",
				"Allowed prompt",
			].join("\n"),
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], { model: TEST_MODEL });
		await subagents(pi);
		getAgentRuntimeComposition(pi).setSelectedAgentContribution({
			prompt: "Main prompt",
			tools: ["subagent_start", "subagent_steer", "subagent_wait"],
			agent: {
				id: "Main",
				tools: ["subagent_start", "subagent_steer", "subagent_wait"],
				agents: ["Allowed"],
			},
		});
		await pi.emit("session_start", { type: "session_start" }, ctx);
		const acceptance = {
			invocationId: "invocation-accepted",
			runtimeLeaseId: "lease-accepted",
			childPiSessionId: "child-accepted",
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, "child.jsonl"),
			modelId: "openai/test-model",
			thinking: "high",
			contextWindow: 128_000,
		} as unknown as InvocationAcceptance;
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockResolvedValue(acceptance);
		try {
			const result = await getTool(pi, "subagent_start").execute(
				"accepted-start",
				{
					agentId: "Allowed",
					taskName: "Trace accepted evidence",
					prompt: "Inspect presentation evidence",
				},
				undefined,
				undefined,
				ctx,
			);

			expect({
				content: result.content,
				details: result.details,
				journalKinds: pi.appendedEntries.map((entry) => {
					const record = Array.isArray(entry) ? entry[1] : undefined;
					return typeof record === "object" && record !== null
						? Reflect.get(record, "kind")
						: undefined;
				}),
			}).toEqual({
				content: [
					{
						type: "text",
						text: '{"outcome":"accepted","sessionId":1}',
					},
				],
				details: {
					outcome: "accepted",
					sessionId: 1,
					presentationKind: "accepted",
					agentId: "Allowed",
					taskName: "Trace accepted evidence",
					modelId: "openai/test-model",
					thinking: "high",
				},
				journalKinds: ["session-accepted"],
			});
		} finally {
			startSpy.mockRestore();
		}
	});

	test("applies independent descriptions without leaking between runtimes", async () => {
		// Purpose: every subagent tool must resolve its configured description independently while omitted tools retain bundled text.
		// Input and expected output: one, two, and three absolute prompt files customize only their matching tools; a fresh default runtime restores all bundled descriptions.
		// Edge case: sequential extension instances share the process but must not share mutable registration state.
		// Dependencies: production entry registration, suite-owned config, and isolated prompt files.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		const promptFiles = {
			startDescriptionPromptFile: join(suiteDir, "start-custom.md"),
			steerDescriptionPromptFile: join(suiteDir, "steer-custom.md"),
			waitDescriptionPromptFile: join(suiteDir, "wait-custom.md"),
		};
		writeFileSync(promptFiles.startDescriptionPromptFile, " custom start ");
		writeFileSync(promptFiles.steerDescriptionPromptFile, " custom steer ");
		writeFileSync(promptFiles.waitDescriptionPromptFile, " custom wait ");
		const defaults = {
			start: renderDescriptionSections(
				readPrompt("start-description.md"),
				true,
			),
			steer: renderDescriptionSections(
				readPrompt("steer-description.md"),
				true,
			),
			wait: readPrompt("wait-description.md"),
		};
		const cases = [
			{
				config: {
					startDescriptionPromptFile: promptFiles.startDescriptionPromptFile,
				},
				expected: {
					start: "custom start",
					steer: defaults.steer,
					wait: defaults.wait,
				},
			},
			{
				config: {
					startDescriptionPromptFile: promptFiles.startDescriptionPromptFile,
					steerDescriptionPromptFile: promptFiles.steerDescriptionPromptFile,
				},
				expected: {
					start: "custom start",
					steer: "custom steer",
					wait: defaults.wait,
				},
			},
			{
				config: promptFiles,
				expected: {
					start: "custom start",
					steer: "custom steer",
					wait: "custom wait",
				},
			},
		] as const;

		for (const configCase of cases) {
			writeFileSync(
				join(configDir, "config.json"),
				JSON.stringify(configCase.config),
			);
			const pi = createPiFake();
			await subagents(pi);
			expect({
				start: getTool(pi, "subagent_start").description,
				steer: getTool(pi, "subagent_steer").description,
				wait: getTool(pi, "subagent_wait").description,
			}).toEqual(configCase.expected);
		}

		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: true }),
		);
		const defaultPi = createPiFake();
		await subagents(defaultPi);
		expect({
			start: getTool(defaultPi, "subagent_start").description,
			steer: getTool(defaultPi, "subagent_steer").description,
			wait: getTool(defaultPi, "subagent_wait").description,
		}).toEqual(defaults);
	});

	test("registers stable subagent tools before asynchronous runtime initialization", async () => {
		// Purpose: agent-core must snapshot all subagent extension tools before asynchronous configuration and session runtime initialization.
		// Input and expected output: a gated config read still exposes each tool once; repeated session and tree events do not register again.
		// Edge case: execution callbacks remain the same registrations while root runtime state is replaced by a later session_start.
		// Dependencies: production extension initialization, gated config reader, and public lifecycle handlers.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		const descriptionFiles = {
			startDescriptionPromptFile: join(suiteDir, "snapshot-start.md"),
			steerDescriptionPromptFile: join(suiteDir, "snapshot-steer.md"),
			waitDescriptionPromptFile: join(suiteDir, "snapshot-wait.md"),
		};
		writeFileSync(
			descriptionFiles.startDescriptionPromptFile,
			"snapshot start",
		);
		writeFileSync(
			descriptionFiles.steerDescriptionPromptFile,
			"snapshot steer",
		);
		writeFileSync(descriptionFiles.waitDescriptionPromptFile, "snapshot wait");
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify(descriptionFiles),
		);
		const entryConfig = await import("./entry-config");
		const readConfig = entryConfig.readConfig;
		let releaseConfig = (): void => undefined;
		const configGate = new Promise<void>((resolve) => {
			releaseConfig = resolve;
		});
		const configSpy = spyOn(entryConfig, "readConfig").mockImplementation(
			async () => {
				await configGate;
				return readConfig();
			},
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		try {
			const initialization = subagents(pi);
			const toolsBeforeConfig = pi.tools.map((tool) => tool.name).sort();
			releaseConfig();
			await initialization;
			await pi.emit("session_start", { type: "session_start" }, ctx);
			await pi.emit("session_tree", { type: "session_tree" }, ctx);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			expect({
				toolsBeforeConfig,
				allRegistrations: pi.tools.map((tool) => tool.name).sort(),
				descriptions: {
					start: getTool(pi, "subagent_start").description,
					steer: getTool(pi, "subagent_steer").description,
					wait: getTool(pi, "subagent_wait").description,
					query: getTool(pi, "subagent_query").description,
				},
			}).toEqual({
				toolsBeforeConfig: [
					"subagent_query",
					"subagent_start",
					"subagent_steer",
					"subagent_wait",
				],
				allRegistrations: [
					"subagent_query",
					"subagent_start",
					"subagent_steer",
					"subagent_wait",
				],
				descriptions: {
					start: "snapshot start",
					steer: "snapshot steer",
					wait: "snapshot wait",
					query: readPrompt("query-description.md"),
				},
			});
		} finally {
			releaseConfig();
			configSpy.mockRestore();
		}
	});

	test("publishes exact subagent schemas", () => {
		// Purpose: all public request schemas must remain closed and machine-readable.
		// Input and expected output: one valid request per tool passes while an extra property, duplicate wait ID, and zero timeout fail.
		// Dependencies: exported production TypeBox schemas.
		expect({
			startValid: Check(SubagentStartParameters, {
				agentId: "SubAgentCoder",
				taskName: "Trace runtime",
				prompt: "Inspect runtime",
			}),
			startExtraRejected: Check(SubagentStartParameters, {
				agentId: "SubAgentCoder",
				taskName: "Trace runtime",
				prompt: "Inspect runtime",
				extra: true,
			}),
			steerValid: Check(SubagentSteerParameters, {
				sessionId: 1,
				prompt: "Change direction",
			}),
			queryValid: Check(SubagentQueryParameters, {
				sessionId: 1,
				question: "What changed?",
			}),
			queryExtraRejected: Check(SubagentQueryParameters, {
				sessionId: 1,
				question: "What changed?",
				extra: true,
			}),
			waitDuplicateRejected: Check(SubagentWaitParameters, {
				sessionIds: [1, 1],
				timeout: 1,
			}),
			waitZeroRejected: Check(SubagentWaitParameters, {
				sessionIds: [1],
				timeout: 0,
			}),
		}).toEqual({
			startValid: true,
			startExtraRejected: false,
			steerValid: true,
			queryValid: true,
			queryExtraRejected: false,
			waitDuplicateRejected: false,
			waitZeroRejected: false,
		});
	});

	test("runs root lifecycle and semantic failure boundaries", async () => {
		// Purpose: registered subagent tools must use one reconstructed root runtime across lifecycle events.
		// Input and expected output: an unavailable start and unknown steer/wait return their stable semantic codes without spawning Pi.
		// Edge case: message reconciliation and shutdown run with an empty owner journal and no UI.
		// Dependencies: production entry handlers, an isolated agent registry, and public session-manager fake methods.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Helper.md"),
			[
				"---",
				"description: Helper",
				"type: subagent",
				"---",
				"Helper runtime prompt",
			].join("\n"),
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);
		const operations = [
			getTool(pi, "subagent_start").execute(
				"start-semantic",
				{
					agentId: "MissingAgent",
					taskName: "Trace runtime",
					prompt: "work",
				},
				undefined,
				undefined,
				ctx,
			),
			getTool(pi, "subagent_steer").execute(
				"steer-semantic",
				{ sessionId: 1, prompt: "change" },
				undefined,
				undefined,
				ctx,
			),
			getTool(pi, "subagent_wait").execute(
				"wait-semantic",
				{ sessionIds: [1], timeout: 1 },
				undefined,
				undefined,
				ctx,
			),
		];
		const failures = await Promise.all(
			operations.map((operation) =>
				operation
					.then(() => ({
						code: "unexpected_success",
						message: "operation unexpectedly succeeded",
					}))
					.catch((error: unknown) => readFailureDetails(error)),
			),
		);
		const promptResults = await pi.emit(
			"before_agent_start",
			{ systemPrompt: "Base" },
			ctx,
		);
		await pi.emit("message_end", { type: "message_end" }, ctx);
		await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);

		expect({ failures, promptResults }).toMatchObject({
			failures: [
				{
					code: "agent_unavailable",
					message: "Subagent MissingAgent is unavailable",
				},
				{ code: "unknown_session", message: "session 1 is unknown" },
				{ code: "unknown_session", message: "session 1 is unknown" },
			],
			promptResults: [
				{
					systemPrompt: expect.stringContaining("Helper"),
				},
			],
		});
	});

	test("recovers active root subagents when Pi reports cancellation as an error", async () => {
		// Purpose: aborting the main Pi agent must stop every active subagent even when Pi reports the final assistant outcome as an error.
		// Input and expected output: an aborted ExtensionContext signal with stopReason error invokes root recovery for the active lease.
		// Edge case: stop and error without an aborted signal leave the child running while cancelled error retains root reconciliation.
		// Dependencies: registered lifecycle handlers, reconstructed root state, AbortController, and root recovery tracking.
		const rootSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: "aborted-root-child",
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, "aborted-root-child.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Cancelled root work",
			creationOrder: 1,
			invocationId: "aborted-root-invocation",
			runtimeLeaseId: "aborted-root-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active" as const,
		} satisfies LogicalSession;
		const entries = [
			{
				type: "custom",
				id: "aborted-root-accepted",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
				data: {
					kind: "session-accepted",
					session: rootSession,
				} satisfies JournalRecord,
			},
		];
		const pi = createPiFake();
		const ctx = createContext(suiteDir, entries);
		const observedLeaseIds: string[][] = [];
		let reconcileCalls = 0;
		const runtimeFailure = await import("./runtime-failure");
		const recoverySpy = spyOn(
			runtimeFailure,
			"recoverRootShutdown",
		).mockImplementation(async (options) => {
			if (!(options.store instanceof SessionStore)) {
				throw new Error("root recovery store is not SessionStore");
			}
			const store = options.store;
			const reconcileActive = store.reconcileActive.bind(store);
			spyOn(store, "reconcileActive").mockImplementation(async (writer) => {
				reconcileCalls += 1;
				return reconcileActive(writer);
			});
			observedLeaseIds.push([
				...(await options.coordinator.shutdown(options.owner)),
			]);
		});
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			for (const stopReason of ["stop", "error"] as const) {
				await pi.emit(
					"agent_end",
					{
						type: "agent_end",
						messages: [{ role: "assistant", stopReason }],
					},
					ctx,
				);
			}
			expect(observedLeaseIds).toEqual([]);

			const cancellation = new AbortController();
			cancellation.abort();
			await pi.emit(
				"agent_end",
				{
					type: "agent_end",
					messages: [{ role: "assistant", stopReason: "error" }],
				},
				createContext(suiteDir, entries, { signal: cancellation.signal }),
			);
			await pi.emit("message_end", { type: "message_end" }, ctx);

			expect({ observedLeaseIds, reconcileCalls }).toEqual({
				observedLeaseIds: [[rootSession.runtimeLeaseId]],
				reconcileCalls: 1,
			});
		} finally {
			recoverySpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("cancels registered root waits before rejection and later history delivery", async () => {
		// Purpose: Pi abort must remove root wait admission before the registered tool rejects or later feedback is routed.
		// Input and expected output: two aborted calls settle promptly with their Pi reasons; the second is admissible and child feedback reaches history once.
		// Edge case: feedback arrives only after both aborted waits have removed their claims and timers.
		// Dependencies: registered production tool, AbortController, reconstructed active session, coordinator observation, and public Pi writer fakes.
		const session = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: "abort-child",
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, "abort-child.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Abort wait",
			creationOrder: 1,
			invocationId: "abort-invocation",
			runtimeLeaseId: "abort-child-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active" as const,
		} satisfies LogicalSession;
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		const registerOwner = SubagentCoordinator.prototype.registerOwner;
		let coordinator: SubagentCoordinator | undefined;
		const registerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (this: SubagentCoordinator, owner) {
			coordinator = this;
			return registerOwner.call(this, owner);
		});
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			if (coordinator === undefined) {
				throw new Error("root session did not expose its coordinator");
			}
			await coordinator.applyReconciledSessions([session]);
			const tool = getTool(pi, "subagent_wait");
			const firstController = new AbortController();
			const firstReason = new Error("cancel first root wait");
			const first = tool
				.execute(
					"root-abort-1",
					{ sessionIds: [1], timeout: 3600 },
					firstController.signal,
					undefined,
					ctx,
				)
				.then(() => "normal")
				.catch((error: unknown) => error);
			await Promise.resolve();
			firstController.abort(firstReason);
			const firstPromptOutcome = await Promise.race([
				first,
				new Promise<"pending">((resolve) =>
					setTimeout(() => resolve("pending"), 0),
				),
			]);

			const secondController = new AbortController();
			const secondReason = new Error("cancel second root wait");
			const second = tool
				.execute(
					"root-abort-2",
					{ sessionIds: [1], timeout: 3600 },
					secondController.signal,
					undefined,
					ctx,
				)
				.then(() => "normal")
				.catch((error: unknown) => error);
			await Promise.resolve();
			secondController.abort(secondReason);
			const secondPromptOutcome = await Promise.race([
				second,
				new Promise<"pending">((resolve) =>
					setTimeout(() => resolve("pending"), 0),
				),
			]);
			if (coordinator === undefined) {
				throw new Error("registered wait did not expose its coordinator");
			}
			await coordinator.observeInvocation({
				kind: "terminal",
				invocationId: session.invocationId,
				status: "success",
				text: "later root feedback",
			});
			const finalOutcomes = await Promise.all([first, second]);
			const waitClaims = pi.appendedEntries.filter((entry) => {
				const record = Array.isArray(entry) ? entry[1] : undefined;
				return (
					typeof record === "object" &&
					record !== null &&
					Reflect.get(record, "kind") === "wait-claimed"
				);
			}).length;

			expect({
				firstPromptUsedOriginalReason: firstPromptOutcome === firstReason,
				secondPromptUsedOriginalReason: secondPromptOutcome === secondReason,
				finalOutcomesUsedOriginalReasons:
					finalOutcomes[0] === firstReason && finalOutcomes[1] === secondReason,
				waitClaims,
				historyWrites: pi.sentMessages.length,
			}).toEqual({
				firstPromptUsedOriginalReason: true,
				secondPromptUsedOriginalReason: true,
				finalOutcomesUsedOriginalReasons: true,
				waitClaims: 0,
				historyWrites: 1,
			});
		} finally {
			registerSpy.mockRestore();
		}
	});

	test("awaits root recovery before writer unregister and runtime disposal", async () => {
		// Purpose: the registered root session_shutdown handler must retain runtime state and its active writer until non-empty closure recovery settles.
		// Input and expected output: one reconstructed lease enters a gated recovery; the handler stays pending, remains reconcilable, then unregisters and clears once.
		// Edge case: a second shutdown and later message reconciliation must not reuse the disposed root runtime.
		// Dependencies: registered lifecycle handler, production root recovery binding, coordinator closure, and session store lifecycle.
		const rootSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: "root-child",
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, "missing-child.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Root shutdown",
			creationOrder: 1,
			invocationId: "root-shutdown-invocation",
			runtimeLeaseId: "root-shutdown-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active" as const,
		} satisfies LogicalSession;
		const entries = [
			{
				type: "custom",
				id: "root-shutdown-accepted",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
				data: {
					kind: "session-accepted",
					session: rootSession,
				} satisfies JournalRecord,
			},
		];
		const pi = createPiFake();
		const ctx = createContext(suiteDir, entries);
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);
		let releaseRecovery = (): void => undefined;
		const recoveryGate = new Promise<void>((resolve) => {
			releaseRecovery = resolve;
		});
		let markRecoveryStarted = (): void => undefined;
		const recoveryStarted = new Promise<void>((resolve) => {
			markRecoveryStarted = resolve;
		});
		let observedLeaseIds: readonly string[] = [];
		let writerUnregistered = false;
		let reconcileCalls = 0;
		const runtimeFailure = await import("./runtime-failure");
		const recoverySpy = spyOn(
			runtimeFailure,
			"recoverRootShutdown",
		).mockImplementation(async (options) => {
			if (!(options.store instanceof SessionStore)) {
				throw new Error("root recovery store is not SessionStore");
			}
			const store = options.store;
			const unregisterActive = store.unregisterActive.bind(store);
			spyOn(store, "unregisterActive").mockImplementation(
				(ownerPiSessionId) => {
					writerUnregistered = true;
					unregisterActive(ownerPiSessionId);
				},
			);
			const reconcileActive = store.reconcileActive.bind(store);
			spyOn(store, "reconcileActive").mockImplementation(async (writer) => {
				reconcileCalls += 1;
				return reconcileActive(writer);
			});
			observedLeaseIds = await options.coordinator.shutdown(options.owner);
			markRecoveryStarted();
			await recoveryGate;
		});
		try {
			let shutdownSettled = false;
			const shutdown = pi
				.emit("session_shutdown", { type: "session_shutdown" }, ctx)
				.then(() => {
					shutdownSettled = true;
				});
			await recoveryStarted;
			const shutdownSettledBeforeRelease = shutdownSettled;
			const writerUnregisteredBeforeRelease = writerUnregistered;
			await pi.emit("message_end", { type: "message_end" }, ctx);
			const reconcileCallsWhileRetained = reconcileCalls;
			releaseRecovery();
			await shutdown;
			await pi.emit("message_end", { type: "message_end" }, ctx);
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);

			expect({
				observedLeaseIds,
				shutdownSettledBeforeRelease,
				writerUnregisteredBeforeRelease,
				reconcileCallsWhileRetained,
				shutdownSettled,
				writerUnregistered,
				reconcileCallsAfterDisposal: reconcileCalls,
				recoveryCalls: recoverySpy.mock.calls.length,
			}).toEqual({
				observedLeaseIds: [rootSession.runtimeLeaseId],
				shutdownSettledBeforeRelease: false,
				writerUnregisteredBeforeRelease: false,
				reconcileCallsWhileRetained: 1,
				shutdownSettled: true,
				writerUnregistered: true,
				reconcileCallsAfterDisposal: 1,
				recoveryCalls: 1,
			});
		} finally {
			recoverySpy.mockRestore();
		}
	});

	test("joins in-flight runtime recovery before registered root disposal", async () => {
		// Purpose: registered root session_shutdown must join runtime-failure reconciliation that already owns a released writer.
		// Input and expected output: failure recovery blocks offline reconciliation; root closure completes, but writer unregister and runtime disposal wait for both.
		// Edge case: the earlier recovery has removed its remote writer, so standalone root closure cannot rediscover that owner.
		// Dependencies: registered lifecycle handler, recovery tracker, production recovery functions, and root store lifecycle.
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);
		const runtimeFailure = await import("./runtime-failure");
		const recoverRootShutdown = runtimeFailure.recoverRootShutdown;
		let writerUnregistered = false;
		let reconcileCalls = 0;
		const rootRecoverySpy = spyOn(
			runtimeFailure,
			"recoverRootShutdown",
		).mockImplementation(async (options) => {
			if (!(options.store instanceof SessionStore)) {
				throw new Error("root recovery store is not SessionStore");
			}
			const store = options.store;
			const unregisterActive = store.unregisterActive.bind(store);
			spyOn(store, "unregisterActive").mockImplementation(
				(ownerPiSessionId) => {
					writerUnregistered = true;
					unregisterActive(ownerPiSessionId);
				},
			);
			const reconcileActive = store.reconcileActive.bind(store);
			spyOn(store, "reconcileActive").mockImplementation(async (writer) => {
				reconcileCalls += 1;
				return reconcileActive(writer);
			});
			await recoverRootShutdown(options);
		});
		let releaseReconciliation = (): void => undefined;
		const reconciliationGate = new Promise<void>((resolve) => {
			releaseReconciliation = resolve;
		});
		let markReconciliationStarted = (): void => undefined;
		const reconciliationStarted = new Promise<void>((resolve) => {
			markReconciliationStarted = resolve;
		});
		let writerReleased = false;
		let runtimeSettled = false;
		const failureOwner: OwnerIdentity = {
			ownerPiSessionId: "failure-owner",
			ownerSessionFile: join(suiteDir, "failure-owner.jsonl"),
		};
		const runtimeRecoveryFactory = () =>
			runtimeFailure
				.recoverRuntimeFailure(
					{
						observeRuntimeFailure: async () => ["failure-lease"],
						persistDeferredTerminals: async () => undefined,
						applyReconciledSessions: async () => undefined,
					},
					{
						releaseRemoteLease: () => {
							writerReleased = true;
							return [failureOwner];
						},
						reconcileOffline: async () => {
							markReconciliationStarted();
							await reconciliationGate;
							return [];
						},
					},
					{ runtimeLeaseId: "failure-lease", reason: "channel_disconnected" },
				)
				.then(() => {
					runtimeSettled = true;
				});
		const closeAndDrain = RuntimeFailureRecoveryTracker.prototype.closeAndDrain;
		const drainSpy = spyOn(
			RuntimeFailureRecoveryTracker.prototype,
			"closeAndDrain",
		).mockImplementation(function (
			this: RuntimeFailureRecoveryTracker,
			rootRecoveryFactory,
		) {
			this.start(runtimeRecoveryFactory);
			return closeAndDrain.call(this, rootRecoveryFactory);
		});
		try {
			let shutdownSettled = false;
			const shutdown = pi
				.emit("session_shutdown", { type: "session_shutdown" }, ctx)
				.then(() => {
					shutdownSettled = true;
				});
			await reconciliationStarted;
			const shutdownSettledBeforeRuntime = shutdownSettled;
			const writerUnregisteredBeforeRuntime = writerUnregistered;
			const runtimeSettledBeforeRelease = runtimeSettled;
			await pi.emit("message_end", { type: "message_end" }, ctx);
			const reconcileCallsWhilePending = reconcileCalls;
			releaseReconciliation();
			await shutdown;
			await pi.emit("message_end", { type: "message_end" }, ctx);

			expect({
				writerReleased,
				shutdownSettledBeforeRuntime,
				writerUnregisteredBeforeRuntime,
				runtimeSettledBeforeRelease,
				reconcileCallsWhilePending,
				runtimeSettled,
				shutdownSettled,
				writerUnregistered,
				reconcileCallsAfterDisposal: reconcileCalls,
				drainCalls: drainSpy.mock.calls.length,
			}).toEqual({
				writerReleased: true,
				shutdownSettledBeforeRuntime: false,
				writerUnregisteredBeforeRuntime: false,
				runtimeSettledBeforeRelease: false,
				reconcileCallsWhilePending: 1,
				runtimeSettled: true,
				shutdownSettled: true,
				writerUnregistered: true,
				reconcileCallsAfterDisposal: 1,
				drainCalls: 1,
			});
		} finally {
			drainSpy.mockRestore();
			rootRecoverySpy.mockRestore();
			releaseReconciliation();
		}
	});

	test("propagates undefined recovery rejection without root disposal", async () => {
		// Purpose: a joined runtime-failure rejection with any reason must reject registered root shutdown and preserve ownership.
		// Input and expected output: offline reconciliation rejects with undefined after root closure; shutdown returns an Error without unregister or disposal.
		// Edge case: undefined must remain a rejection instead of matching an empty failure sentinel.
		// Dependencies: registered lifecycle handler, recovery tracker rejection, and retained root store.
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);
		const runtimeFailure = await import("./runtime-failure");
		const recoverRootShutdown = runtimeFailure.recoverRootShutdown;
		let writerUnregistered = false;
		let reconcileCalls = 0;
		const rootRecoverySpy = spyOn(
			runtimeFailure,
			"recoverRootShutdown",
		).mockImplementation(async (options) => {
			if (!(options.store instanceof SessionStore)) {
				throw new Error("root recovery store is not SessionStore");
			}
			const store = options.store;
			const unregisterActive = store.unregisterActive.bind(store);
			spyOn(store, "unregisterActive").mockImplementation(
				(ownerPiSessionId) => {
					writerUnregistered = true;
					unregisterActive(ownerPiSessionId);
				},
			);
			const reconcileActive = store.reconcileActive.bind(store);
			spyOn(store, "reconcileActive").mockImplementation(async (writer) => {
				reconcileCalls += 1;
				return reconcileActive(writer);
			});
			await recoverRootShutdown(options);
		});
		let rejectReconciliation = (): void => undefined;
		const rejectionGate = new Promise<void>((resolve) => {
			rejectReconciliation = resolve;
		});
		let markReconciliationStarted = (): void => undefined;
		const reconciliationStarted = new Promise<void>((resolve) => {
			markReconciliationStarted = resolve;
		});
		const failureOwner: OwnerIdentity = {
			ownerPiSessionId: "rejected-owner",
			ownerSessionFile: join(suiteDir, "rejected-owner.jsonl"),
		};
		const runtimeRecoveryFactory = () =>
			runtimeFailure.recoverRuntimeFailure(
				{
					observeRuntimeFailure: async () => ["rejected-lease"],
					persistDeferredTerminals: async () => undefined,
					applyReconciledSessions: async () => undefined,
				},
				{
					releaseRemoteLease: () => [failureOwner],
					reconcileOffline: async () => {
						markReconciliationStarted();
						await rejectionGate;
						return Promise.reject(undefined);
					},
				},
				{ runtimeLeaseId: "rejected-lease", reason: "channel_disconnected" },
			);
		const closeAndDrain = RuntimeFailureRecoveryTracker.prototype.closeAndDrain;
		const drainSpy = spyOn(
			RuntimeFailureRecoveryTracker.prototype,
			"closeAndDrain",
		).mockImplementation(function (
			this: RuntimeFailureRecoveryTracker,
			rootRecoveryFactory,
		) {
			this.start(runtimeRecoveryFactory);
			return closeAndDrain.call(this, rootRecoveryFactory);
		});
		try {
			let shutdownError = "";
			const shutdown = pi
				.emit("session_shutdown", { type: "session_shutdown" }, ctx)
				.catch((error: unknown) => {
					shutdownError =
						error instanceof Error ? error.message : String(error);
				});
			await reconciliationStarted;
			rejectReconciliation();
			await shutdown;
			await pi.emit("message_end", { type: "message_end" }, ctx);

			expect({
				shutdownError,
				writerUnregistered,
				reconcileCallsAfterRejection: reconcileCalls,
				drainCalls: drainSpy.mock.calls.length,
			}).toEqual({
				shutdownError: "undefined",
				writerUnregistered: false,
				reconcileCallsAfterRejection: 1,
				drainCalls: 1,
			});
		} finally {
			drainSpy.mockRestore();
			rootRecoverySpy.mockRestore();
			rejectReconciliation();
		}
	});

	test("enforces the prompt-visible callable-agent policy at runtime", async () => {
		// Purpose: prompt visibility and start authorization must share one effective allowlist.
		// Input and expected output: top-level and nested policies omit Blocked, reject its start as agent_unavailable, and still attempt Allowed.
		// Edge case: Blocked exists in the global callable registry, while nested policy must override the top-level main-agent policy.
		// Dependencies: production entry composition, isolated agent definitions, and an auth boundary that prevents process spawn.
		// Arrange.
		for (const [fileName, content] of [
			[
				"Allowed.md",
				[
					"---",
					"description: Allowed",
					"type: subagent",
					"---",
					"Allowed prompt",
				].join("\n"),
			],
			[
				"Blocked.md",
				[
					"---",
					"description: Blocked",
					"type: subagent",
					"---",
					"Blocked prompt",
				].join("\n"),
			],
			[
				"Parent.md",
				[
					"---",
					"description: Parent",
					"type: subagent",
					"agents:",
					"  - Allowed",
					"---",
					"Parent prompt",
				].join("\n"),
			],
		] as const) {
			writeFileSync(
				join(suiteDir, "agent-selection", "agents", fileName),
				content,
			);
		}
		const observations: Array<{
			readonly scope: string;
			readonly blockedCode: string;
			readonly allowedCode: string;
			readonly launchAttemptsAfterBlocked: number;
			readonly totalLaunchAttempts: number;
			readonly appendedAfterBlocked: number;
			readonly prompt: string;
		}> = [];

		// Act.
		for (const policyCase of [
			{
				scope: "top-level",
				selectedAgentId: undefined,
				mainAllowed: ["Allowed"],
			},
			{ scope: "nested", selectedAgentId: "Parent", mainAllowed: ["Blocked"] },
		] as const) {
			if (policyCase.selectedAgentId === undefined) {
				delete process.env[AGENT_ID_ENV];
			} else {
				process.env[AGENT_ID_ENV] = policyCase.selectedAgentId;
			}
			let launchAttempts = 0;
			const pi = createPiFake();
			const ctx = createContext(suiteDir, [], {
				model: TEST_MODEL,
				onAuthRequest: () => {
					launchAttempts += 1;
					throw new Error("controlled launch boundary");
				},
			});
			await subagents(pi);
			getAgentRuntimeComposition(pi).setSelectedAgentContribution({
				prompt: "Main prompt",
				tools: ["subagent_start", "subagent_steer", "subagent_wait"],
				agent: {
					id: "Main",
					tools: ["subagent_start", "subagent_steer", "subagent_wait"],
					agents: policyCase.mainAllowed,
				},
			});
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const prompt = JSON.stringify(
				await pi.emit("before_agent_start", { systemPrompt: "Base" }, ctx),
			);
			const blockedCode = await getTool(pi, "subagent_start")
				.execute(
					`blocked-${policyCase.scope}`,
					{
						agentId: "Blocked",
						taskName: "Blocked task",
						prompt: "Do not start",
					},
					undefined,
					undefined,
					ctx,
				)
				.then(() => "unexpected_success")
				.catch((error: unknown) => readCode(readFailureDetails(error)));
			const launchAttemptsAfterBlocked = launchAttempts;
			const appendedAfterBlocked = pi.appendedEntries.length;
			const allowedCode = await getTool(pi, "subagent_start")
				.execute(
					`allowed-${policyCase.scope}`,
					{
						agentId: "Allowed",
						taskName: "Allowed task",
						prompt: "Attempt launch",
					},
					undefined,
					undefined,
					ctx,
				)
				.then(() => "unexpected_success")
				.catch((error: unknown) => readCode(readFailureDetails(error)));
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			observations.push({
				scope: policyCase.scope,
				blockedCode,
				allowedCode,
				launchAttemptsAfterBlocked,
				totalLaunchAttempts: launchAttempts,
				appendedAfterBlocked,
				prompt,
			});
		}

		// Assert.
		expect(
			observations.map(
				({ scope, blockedCode, launchAttemptsAfterBlocked }) => ({
					scope,
					blockedCode,
					launchAttemptsAfterBlocked,
				}),
			),
		).toEqual([
			{
				scope: "top-level",
				blockedCode: "agent_unavailable",
				launchAttemptsAfterBlocked: 0,
			},
			{
				scope: "nested",
				blockedCode: "agent_unavailable",
				launchAttemptsAfterBlocked: 0,
			},
		]);
		expect(
			observations.map(
				({
					scope,
					allowedCode,
					totalLaunchAttempts,
					appendedAfterBlocked,
				}) => ({
					scope,
					allowedCode,
					totalLaunchAttempts,
					appendedAfterBlocked,
				}),
			),
		).toEqual([
			{
				scope: "top-level",
				allowedCode: "start_failed",
				totalLaunchAttempts: 1,
				appendedAfterBlocked: 0,
			},
			{
				scope: "nested",
				allowedCode: "start_failed",
				totalLaunchAttempts: 1,
				appendedAfterBlocked: 0,
			},
		]);
		for (const observation of observations) {
			expect(observation.prompt).toContain("Allowed");
			expect(observation.prompt).not.toContain("Blocked");
		}
	});

	test("reconstructs repeated owner-local IDs by complete stable key", async () => {
		// Purpose: recursive entry reconstruction must retain sessions whose numeric IDs repeat under different direct owners.
		// Input and expected output: root child 1 and nested child 1 are each added once, resolve for their direct owners, and select the nested policy for the grandchild owner.
		// Edge case: the root session is cataloged first, so numeric-only deduplication would discard the nested stable key.
		// Dependencies: production entry reconstruction, a public persisted child SessionManager, the production catalog, and callable-agent policy routing.
		// Arrange.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: true, maxDepth: 2 }),
		);
		const nestedOwnerManager = SessionManager.create(
			join(suiteDir, "nested-owner"),
			join(suiteDir, "nested-owner"),
			{ id: "nested-owner" },
		);
		const nestedOwnerSeed: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "nested owner seed" }],
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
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
			stopReason: "stop",
			timestamp: 1,
		};
		nestedOwnerManager.appendMessage(nestedOwnerSeed);
		const nestedSession = {
			key: {
				ownerPiSessionId: nestedOwnerManager.getSessionId(),
				ownerLocalSessionId: 1,
			},
			childPiSessionId: "grandchild-owner",
			childSessionDir: join(suiteDir, "grandchild-owner"),
			childSessionFile: join(suiteDir, "missing-grandchild.jsonl"),
			agentId: "NestedParent",
			taskName: "Nested task",
			creationOrder: 1,
			invocationId: "nested-invocation",
			runtimeLeaseId: "nested-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		} satisfies LogicalSession;
		nestedOwnerManager.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: nestedSession,
		} satisfies JournalRecord);
		const nestedOwnerFile = nestedOwnerManager.getSessionFile();
		if (nestedOwnerFile === undefined) {
			throw new Error(
				"nested owner SessionManager did not create a session file",
			);
		}
		const rootSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: nestedOwnerManager.getSessionId(),
			childSessionDir: nestedOwnerManager.getSessionDir(),
			childSessionFile: nestedOwnerFile,
			agentId: "Parent",
			taskName: "Root task",
			creationOrder: 1,
			invocationId: "root-invocation",
			runtimeLeaseId: "root-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		} satisfies LogicalSession;
		const entries = [
			{
				type: "custom",
				id: "root-journal",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
				data: {
					kind: "session-accepted",
					session: rootSession,
				} satisfies JournalRecord,
			},
		];
		const rootOwner: OwnerIdentity = {
			ownerPiSessionId: rootSession.key.ownerPiSessionId,
			ownerSessionFile: join(suiteDir, "owner.jsonl"),
		};
		const nestedOwner: OwnerIdentity = {
			ownerPiSessionId: nestedSession.key.ownerPiSessionId,
			ownerSessionFile: nestedOwnerFile,
		};
		const grandchildOwner: OwnerIdentity = {
			ownerPiSessionId: nestedSession.childPiSessionId,
			ownerSessionFile: nestedSession.childSessionFile,
		};
		const agents: readonly AgentDefinition[] = [
			{
				id: "Allowed",
				description: "Allowed",
				type: "subagent",
				prompt: "Allowed prompt",
			},
			{
				id: "Blocked",
				description: "Blocked",
				type: "subagent",
				prompt: "Blocked prompt",
			},
			{
				id: "Parent",
				description: "Parent",
				type: "subagent",
				prompt: "Parent prompt",
				agents: ["Blocked"],
			},
			{
				id: "NestedParent",
				description: "Nested parent",
				type: "subagent",
				prompt: "Nested parent prompt",
				agents: ["Allowed"],
			},
		];
		const addedKeys: string[] = [];
		let reconstructedCatalog: SessionCatalog | undefined;
		const originalAdd = SessionCatalog.prototype.add;
		const addSpy = spyOn(SessionCatalog.prototype, "add").mockImplementation(
			function (this: SessionCatalog, session: LogicalSession): void {
				reconstructedCatalog = this;
				addedKeys.push(
					`${session.key.ownerPiSessionId}:${session.key.ownerLocalSessionId}`,
				);
				originalAdd.call(this, session);
			},
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir, entries);
		await subagents(pi);

		// Act.
		try {
			await pi.emit("session_start", { type: "session_start" }, ctx);
		} finally {
			addSpy.mockRestore();
		}
		if (reconstructedCatalog === undefined) {
			throw new Error("entry reconstruction did not create a session catalog");
		}
		const rootResolved = reconstructedCatalog.get(rootOwner, 1);
		const nestedResolved = reconstructedCatalog.get(nestedOwner, 1);
		const directNestedSelectedAgentId = resolveCallerSelectedAgentId(
			rootOwner,
			nestedOwner,
			reconstructedCatalog,
			undefined,
		);
		const grandchildSelectedAgentId = resolveCallerSelectedAgentId(
			rootOwner,
			grandchildOwner,
			reconstructedCatalog,
			undefined,
		);
		const grandchildAvailability = {
			allowed: isAgentAvailableForCaller({
				agents,
				sessionAgent: { id: "Main", agents: ["Blocked"] },
				rootOwner,
				caller: grandchildOwner,
				catalog: reconstructedCatalog,
				rootSelectedAgentId: undefined,
				requestedAgentId: "Allowed",
			}),
			blocked: isAgentAvailableForCaller({
				agents,
				sessionAgent: { id: "Main", agents: ["Blocked"] },
				rootOwner,
				caller: grandchildOwner,
				catalog: reconstructedCatalog,
				rootSelectedAgentId: undefined,
				requestedAgentId: "Blocked",
			}),
		};
		await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);

		// Assert.
		expect({
			addedKeys,
			rootStableKey: rootResolved?.key,
			nestedStableKey: nestedResolved?.key,
			directNestedSelectedAgentId,
			grandchildSelectedAgentId,
			grandchildAvailability,
		}).toEqual({
			addedKeys: ["owner-pi:1", "nested-owner:1"],
			rootStableKey: rootSession.key,
			nestedStableKey: nestedSession.key,
			directNestedSelectedAgentId: "Parent",
			grandchildSelectedAgentId: "NestedParent",
			grandchildAvailability: { allowed: true, blocked: false },
		});
	});

	test("materializes forked direct and nested sessions for root consumers", async () => {
		// Purpose: a native fork must rebase retained terminal-success hierarchy before root reconstruction.
		// Input and expected output: persisted direct and nested successful source sessions become independent fork-owned sessions that steer, wait, query, and management resolve without not_owner.
		// Edge cases: maxDepth zero disables new delegation but retains nested hierarchy, and source paths must not survive in fork snapshots.
		// Dependencies: public SessionManager fixtures, actual session_start fork emission, production materialization, management projection, and injected completion and supervisor fakes.
		initTheme(undefined, false);
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: true, maxDepth: 0 }),
		);
		const sourceRoot = createPersistedSession(join(suiteDir, "source-root"), {
			id: "source-root",
			text: "source root",
		});
		const sourceChild = createPersistedSession(join(suiteDir, "source-child"), {
			id: "source-child",
			text: "source child",
		});
		const sourceGrandchild = createPersistedSession(
			join(suiteDir, "source-grandchild"),
			{ id: "source-grandchild", text: "source grandchild" },
		);
		const sourceChildFile = sourceChild.getSessionFile();
		const sourceGrandchildFile = sourceGrandchild.getSessionFile();
		if (sourceChildFile === undefined || sourceGrandchildFile === undefined) {
			throw new Error("source fixture sessions must be persisted");
		}
		const nested = {
			key: {
				ownerPiSessionId: sourceChild.getSessionId(),
				ownerLocalSessionId: 1,
			},
			childPiSessionId: sourceGrandchild.getSessionId(),
			childSessionDir: sourceGrandchild.getSessionDir(),
			childSessionFile: sourceGrandchildFile,
			agentId: "SubAgentCoder",
			taskName: "Nested retained task",
			creationOrder: 1,
			invocationId: "nested-invocation",
			runtimeLeaseId: "nested-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		} satisfies LogicalSession;
		sourceChild.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "owner-snapshot",
			ownerPiSessionId: sourceChild.getSessionId(),
			sessions: [nested],
		} satisfies JournalRecord);
		const direct = {
			key: {
				ownerPiSessionId: sourceRoot.getSessionId(),
				ownerLocalSessionId: 4,
			},
			childPiSessionId: sourceChild.getSessionId(),
			childSessionDir: sourceChild.getSessionDir(),
			childSessionFile: sourceChildFile,
			agentId: "SubAgentCoder",
			taskName: "Direct retained task",
			creationOrder: 1,
			invocationId: "direct-invocation",
			runtimeLeaseId: "direct-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		} satisfies LogicalSession;
		sourceRoot.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "owner-snapshot",
			ownerPiSessionId: sourceRoot.getSessionId(),
			sessions: [direct],
		} satisfies JournalRecord);
		const forkFile = sourceRoot.createBranchedSession(
			sourceRoot.getLeafId() ?? "",
		);
		if (forkFile === undefined) {
			throw new Error("fork fixture must be persisted");
		}
		const fork = SessionManager.open(forkFile, sourceRoot.getSessionDir());
		let screen: ManagementScreen | undefined;
		const pi = createPiFake({
			appendEntry: (customType, data) =>
				fork.appendCustomEntry(customType, data),
		});
		const ctx = {
			...createContext(suiteDir, [], {
				mode: "tui",
				model: TEST_MODEL,
				authenticated: true,
				custom: async (factory: unknown) => {
					screen = (
						factory as (
							tui: TUI,
							theme: Theme,
							keybindings: KeybindingsManager,
							done: () => void,
						) => ManagementScreen
					)(
						{
							terminal: { rows: 18, columns: 100 },
							requestRender: () => undefined,
							setFocus: () => undefined,
						} as unknown as TUI,
						{
							fg: (_color: string, text: string) => text,
							bg: (_color: string, text: string) => text,
							bold: (text: string) => text,
						} as Theme,
						new KeybindingsManager({
							"tui.input.submit": { defaultKeys: "enter" },
							"tui.select.up": { defaultKeys: "up" },
							"tui.select.down": { defaultKeys: "down" },
							"tui.select.pageUp": { defaultKeys: "pageUp" },
							"tui.select.pageDown": { defaultKeys: "pageDown" },
							"tui.select.confirm": { defaultKeys: "enter" },
							"app.tools.expand": { defaultKeys: "ctrl+o" },
						}),
						() => undefined,
					);
					return undefined;
				},
			}),
			sessionManager: fork,
		} as ExtensionContext;
		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "fork query answer" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const continueSpy = spyOn(
			InvocationSupervisor.prototype,
			"continue",
		).mockResolvedValue({
			invocationId: "continued-direct",
			runtimeLeaseId: "continued-direct-lease",
			childPiSessionId: "continued-direct-child",
			childSessionDir: join(suiteDir, "continued"),
			childSessionFile: join(suiteDir, "continued", "child.jsonl"),
		});
		try {
			await subagents(pi, { completeSimple: async () => response });
			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "fork" } satisfies SessionStartEvent,
				ctx,
			);
			const persisted = new SessionStore().fold(fork.getBranch()).sessions;
			const forkedDirect = persisted.find(
				(session) => session.key.ownerLocalSessionId === 4,
			);
			const command = pi.commands.find(({ name }) => name === "subagents");
			await command?.handler("", ctx);
			if (screen === undefined || forkedDirect === undefined) {
				throw new Error("fork runtime did not reconstruct retained hierarchy");
			}
			screen.handleInput("\u001b[C");
			const query = await getTool(pi, "subagent_query").execute(
				"fork-query",
				{ sessionId: 4, question: "What was retained?" },
				undefined,
				undefined,
				ctx,
			);
			const wait = await getTool(pi, "subagent_wait").execute(
				"fork-wait",
				{ sessionIds: [4], timeout: 1 },
				undefined,
				undefined,
				ctx,
			);
			const steer = await getTool(pi, "subagent_steer").execute(
				"fork-steer",
				{ sessionId: 4, prompt: "continue" },
				undefined,
				undefined,
				ctx,
			);

			expect({
				rootSnapshotWrites: pi.appendedEntries.filter(
					(entry) =>
						Array.isArray(entry) &&
						entry[0] === SUBAGENT_JOURNAL_CUSTOM_TYPE &&
						Reflect.get(entry[1] as object, "kind") === "owner-snapshot",
				).length,
				forkedOwner: forkedDirect.key.ownerPiSessionId,
				independentChildId:
					forkedDirect.childPiSessionId !== sourceChild.getSessionId(),
				independentChildFile: forkedDirect.childSessionFile !== sourceChildFile,
				query: query.content,
				wait: readOutcome(wait),
				steer: readOutcome(steer),
				continueCalls: continueSpy.mock.calls.length,
				hierarchyHasNested: screen
					.render(100)
					.join("\n")
					.includes("Nested retained task"),
			}).toEqual({
				rootSnapshotWrites: 1,
				forkedOwner: fork.getSessionId(),
				independentChildId: true,
				independentChildFile: true,
				query: [{ type: "text", text: "fork query answer" }],
				wait: "no_active_sessions",
				steer: "accepted",
				continueCalls: 1,
				hierarchyHasNested: true,
			});
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		} finally {
			continueSpy.mockRestore();
			screen?.dispose();
		}
	});

	test("allocates above inherited direct IDs after fork materialization", async () => {
		// Purpose: rebased direct sessions must seed owner-local allocation in the fork root.
		// Input and expected output: inherited direct ID 7 followed by a new root start invokes the supervisor with owner-local ID 8.
		// Edge case: the source owner ID differs from the fork owner ID, so stale ownership would reset allocation.
		// Dependencies: public SessionManager fixtures, actual fork session_start emission, and a controlled invocation supervisor start fake.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: true, maxDepth: 1 }),
		);
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Allowed.md"),
			[
				"---",
				"description: Allowed",
				"type: subagent",
				"---",
				"Allowed prompt",
			].join("\n"),
		);
		const sourceRoot = createPersistedSession(
			join(suiteDir, "allocation-root"),
			{ id: "allocation-source", text: "root" },
		);
		const sourceChild = createPersistedSession(
			join(suiteDir, "allocation-child"),
			{ id: "allocation-child", text: "child" },
		);
		const sourceChildFile = sourceChild.getSessionFile();
		if (sourceChildFile === undefined) {
			throw new Error("allocation child must persist");
		}
		sourceRoot.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "owner-snapshot",
			ownerPiSessionId: sourceRoot.getSessionId(),
			sessions: [
				{
					key: {
						ownerPiSessionId: sourceRoot.getSessionId(),
						ownerLocalSessionId: 7,
					},
					childPiSessionId: sourceChild.getSessionId(),
					childSessionDir: sourceChild.getSessionDir(),
					childSessionFile: sourceChildFile,
					agentId: "Allowed",
					taskName: "Inherited",
					creationOrder: 1,
					invocationId: "inherited",
					runtimeLeaseId: "inherited-lease",
					invocationMetadata: TEST_INVOCATION_METADATA,
					state: "terminal-success",
				},
			],
		} satisfies JournalRecord);
		const forkFile = sourceRoot.createBranchedSession(
			sourceRoot.getLeafId() ?? "",
		);
		if (forkFile === undefined) {
			throw new Error("allocation fork must persist");
		}
		const fork = SessionManager.open(forkFile, sourceRoot.getSessionDir());
		const pi = createPiFake({
			appendEntry: (customType, data) =>
				fork.appendCustomEntry(customType, data),
		});
		const ctx = {
			...createContext(suiteDir, [], { model: TEST_MODEL }),
			sessionManager: fork,
		} as ExtensionContext;
		getAgentRuntimeComposition(pi).setSelectedAgentContribution({
			prompt: "Main",
			tools: ["subagent_start"],
			agent: { id: "Main", tools: ["subagent_start"], agents: ["Allowed"] },
		});
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockResolvedValue({
			invocationId: "new",
			runtimeLeaseId: "new-lease",
			childPiSessionId: "new-child",
			childSessionDir: join(suiteDir, "new-child"),
			childSessionFile: join(suiteDir, "new-child", "child.jsonl"),
			modelId: "openai/test-model",
			thinking: "high",
			contextWindow: 128_000,
		} as InvocationAcceptance);
		try {
			await subagents(pi);
			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "fork" } satisfies SessionStartEvent,
				ctx,
			);
			await getTool(pi, "subagent_start").execute(
				"allocation-start",
				{ agentId: "Allowed", taskName: "New", prompt: "work" },
				undefined,
				undefined,
				ctx,
			);
			expect(startSpy.mock.calls[0]?.[0].sessionKey).toEqual({
				ownerPiSessionId: fork.getSessionId(),
				ownerLocalSessionId: 8,
			});
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		} finally {
			startSpy.mockRestore();
		}
	});

	test("returns no_active_sessions for a reconstructed terminal child", async () => {
		// Purpose: a retained terminal logical session must remain addressable without creating a worker process.
		// Input and expected output: reconstructed session 1 produces the exact no_active_sessions wait result.
		// Edge case: the child session file is absent because projection recursion is not needed for agent-facing wait.
		// Dependencies: production entry reconstruction, coordinator, and tool result serialization.
		const acceptedSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: "child-pi",
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, "missing-child.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Trace runtime",
			creationOrder: 1,
			invocationId: "invocation-1",
			runtimeLeaseId: "lease-1",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		};
		const entries = [
			{
				type: "custom",
				id: "journal-1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
				data: { kind: "session-accepted", session: acceptedSession },
			},
		];
		const pi = createPiFake();
		const ctx = createContext(suiteDir, entries);
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);
		const result = await getTool(pi, "subagent_wait").execute(
			"wait-terminal",
			{ sessionIds: [1], timeout: 1 },
			undefined,
			undefined,
			ctx,
		);
		await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);

		expect({ outcome: readOutcome(result), content: result.content }).toEqual({
			outcome: "no_active_sessions",
			content: [{ type: "text", text: '{"outcome":"no_active_sessions"}' }],
		});
	});

	test("keeps malformed-config tool callbacks inert after early registration", async () => {
		// Purpose: exact configuration rejection must coexist with tool registration before asynchronous parsing.
		// Input and expected output: each malformed configuration registers four tools whose execution returns start_failed.
		// Edge case: every case uses a fresh extension runtime so one invalid parse cannot affect another result.
		// Dependencies: suite-owned config file, production parser, and stable registered execution callbacks.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		const invalidContents = [
			JSON.stringify({ enabled: true, unexpected: true }),
			"{",
			"[]",
			JSON.stringify({ enabled: "yes" }),
			JSON.stringify({ maxDepth: -1 }),
		];
		const observations: Array<{
			readonly count: number;
			readonly code: string;
		}> = [];
		for (const [index, content] of invalidContents.entries()) {
			writeFileSync(join(configDir, "config.json"), content);
			const pi = createPiFake();
			const ctx = createContext(suiteDir);
			await subagents(pi);
			const code = await getTool(pi, "subagent_start")
				.execute(
					`invalid-config-${index}`,
					{
						agentId: "SubAgentCoder",
						taskName: "Invalid config",
						prompt: "work",
					},
					undefined,
					undefined,
					ctx,
				)
				.then(() => "normal")
				.catch((error: unknown) => readCode(readFailureDetails(error)));
			observations.push({ count: pi.tools.length, code });
		}

		expect(observations).toEqual(
			invalidContents.map(() => ({ count: 4, code: "start_failed" })),
		);
	});

	test("keeps every bundled description when one configured file is invalid", async () => {
		// Purpose: one invalid description file must reject the complete config without exposing an otherwise valid customization.
		// Input and expected output: a readable start file plus whitespace-only steer file keeps all bundled descriptions and returns start_failed.
		// Edge case: tools remain registered before the failed file read is observed.
		// Dependencies: production config parsing, stable registrations, and inert execution callbacks.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		const startFile = join(suiteDir, "partial-start.md");
		const steerFile = join(suiteDir, "partial-steer.md");
		writeFileSync(startFile, "must not become visible");
		writeFileSync(steerFile, " \n\t ");
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({
				startDescriptionPromptFile: startFile,
				steerDescriptionPromptFile: steerFile,
			}),
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		await subagents(pi);
		const code = await getTool(pi, "subagent_start")
			.execute(
				"invalid-description-config",
				{
					agentId: "SubAgentCoder",
					taskName: "Invalid description config",
					prompt: "work",
				},
				undefined,
				undefined,
				ctx,
			)
			.then(() => "normal")
			.catch((error: unknown) => readCode(readFailureDetails(error)));

		expect({
			code,
			start: getTool(pi, "subagent_start").description,
			steer: getTool(pi, "subagent_steer").description,
			wait: getTool(pi, "subagent_wait").description,
		}).toEqual({
			code: "start_failed",
			start: renderDescriptionSections(
				readPrompt("start-description.md"),
				true,
			),
			steer: renderDescriptionSections(
				readPrompt("steer-description.md"),
				true,
			),
			wait: readPrompt("wait-description.md"),
		});
	});

	test("shows saved children when maxDepth disables new delegation", async () => {
		// Purpose: lowering the delegation limit must not hide historical sessions from management.
		// Input and expected output: one terminal saved child under maxDepth zero remains selectable and continuable.
		// Edge case: persisted visibility is independent from prompt-time subagent_start availability.
		// Dependencies: production entry reconstruction, management screen factory, and a controlled supervisor continuation spy.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: true, maxDepth: 0 }),
		);
		const savedSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
			childPiSessionId: "saved-child",
			childSessionDir: join(suiteDir, "saved-child"),
			childSessionFile: join(suiteDir, "saved-child.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Saved child",
			creationOrder: 1,
			invocationId: "saved-invocation",
			runtimeLeaseId: "saved-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		} satisfies LogicalSession;
		const entries = [
			{
				type: "custom",
				id: "saved-child-journal",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: SUBAGENT_JOURNAL_CUSTOM_TYPE,
				data: {
					kind: "session-accepted",
					session: savedSession,
				} satisfies JournalRecord,
			},
		];
		let screen: ManagementScreen | undefined;
		const tui = {
			terminal: { rows: 18, columns: 80 } as Terminal,
			requestRender: () => undefined,
			setFocus: () => undefined,
		} as unknown as TUI;
		const theme = {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		} as Theme;
		const keybindings = new KeybindingsManager({
			"tui.input.submit": { defaultKeys: "enter" },
			"tui.select.up": { defaultKeys: "up" },
			"tui.select.down": { defaultKeys: "down" },
			"tui.select.pageUp": { defaultKeys: "pageUp" },
			"tui.select.pageDown": { defaultKeys: "pageDown" },
			"tui.select.confirm": { defaultKeys: "enter" },
			"app.tools.expand": { defaultKeys: "ctrl+o" },
		});
		const pi = createPiFake();
		const ctx = createContext(suiteDir, entries, {
			mode: "tui",
			custom: async (factory: unknown) => {
				screen = (
					factory as (
						tui: TUI,
						theme: Theme,
						keybindings: KeybindingsManager,
						done: () => void,
					) => ManagementScreen
				)(tui, theme, keybindings, () => undefined);
				return undefined;
			},
		});
		const continueSpy = spyOn(
			InvocationSupervisor.prototype,
			"continue",
		).mockResolvedValue({
			invocationId: "continued-invocation",
			runtimeLeaseId: "continued-lease",
			childPiSessionId: savedSession.childPiSessionId,
			childSessionDir: savedSession.childSessionDir,
			childSessionFile: savedSession.childSessionFile,
		});
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const command = pi.commands.find(({ name }) => name === "subagents");
			await command?.handler("", ctx);
			if (screen === undefined) {
				throw new Error("management screen was not constructed");
			}
			screen.setEditorText("continue saved child");
			screen.handleInput("\t");
			screen.handleInput("\t");
			screen.handleInput("\r");
			await Promise.resolve();
			await Promise.resolve();

			expect({
				selectedStableKey: screen.getSelectedStableKey(),
				focus: screen.getFocusZone(),
				continueCalls: continueSpy.mock.calls.length,
			}).toEqual({
				selectedStableKey: projectionStableKey(savedSession.key),
				focus: "editor",
				continueCalls: 1,
			});
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		} finally {
			continueSpy.mockRestore();
			screen?.dispose();
		}
	});

	test("reconciles and exposes saved descendants beyond maxDepth", async () => {
		// Purpose: management must expose B and C with reconciled C feedback after the delegation limit is lowered.
		// Input and expected output: public A→B→C persistence under maxDepth one keeps both saved nodes visible.
		// Edge case: root-owned steering of C still fails as not_owner without calling the continuation supervisor.
		// Dependencies: public persisted SessionManager instances, production reconstruction, and the management overlay.
		initTheme(undefined, false);
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: true, maxDepth: 1 }),
		);
		const child = createPersistedSession(join(suiteDir, "B"), {
			id: "B-pi",
			text: "B seed",
		});
		const childFile = child.getSessionFile();
		if (childFile === undefined) {
			throw new Error("B SessionManager did not create a session file");
		}
		const hiddenSession = {
			key: { ownerPiSessionId: child.getSessionId(), ownerLocalSessionId: 2 },
			childPiSessionId: "C-pi",
			childSessionDir: join(suiteDir, "C"),
			childSessionFile: join(suiteDir, "C", "missing.jsonl"),
			agentId: "SubAgentCoder",
			taskName: "Hidden C",
			creationOrder: 1,
			invocationId: "C-invocation",
			runtimeLeaseId: "C-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active" as const,
		};
		child.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: hiddenSession,
		} satisfies JournalRecord);
		child.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "terminal",
			sessionKey: hiddenSession.key,
			invocationId: hiddenSession.invocationId,
			state: "terminal-success",
			disposition: "pending",
			feedback: {
				feedbackId: "C-feedback",
				invocationId: hiddenSession.invocationId,
				sessionKey: hiddenSession.key,
				status: "success",
				output: "C completed",
				presentation: {
					agentId: hiddenSession.agentId,
					taskName: hiddenSession.taskName,
					invocationMetadata: hiddenSession.invocationMetadata,
				},
			},
		} satisfies JournalRecord);
		const parent = createPersistedSession(join(suiteDir, "A"), {
			id: "A-pi",
			text: "A seed",
		});
		const visibleSession = {
			key: { ownerPiSessionId: parent.getSessionId(), ownerLocalSessionId: 1 },
			childPiSessionId: child.getSessionId(),
			childSessionDir: child.getSessionDir(),
			childSessionFile: childFile,
			agentId: "SubAgentCoder",
			taskName: "Visible B",
			creationOrder: 1,
			invocationId: "B-invocation",
			runtimeLeaseId: "B-lease",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "active" as const,
		};
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: visibleSession,
		} satisfies JournalRecord);
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "terminal",
			sessionKey: visibleSession.key,
			invocationId: visibleSession.invocationId,
			state: "terminal-aborted",
			disposition: "withheld-forced-abort",
		} satisfies JournalRecord);
		let screen: ManagementScreen | undefined;
		const tui = {
			terminal: { rows: 18, columns: 100 } as Terminal,
			requestRender: () => undefined,
			setFocus: () => undefined,
		} as unknown as TUI;
		const theme = {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		} as Theme;
		const keybindings = new KeybindingsManager({
			"tui.input.submit": { defaultKeys: "enter" },
			"tui.select.up": { defaultKeys: "up" },
			"tui.select.down": { defaultKeys: "down" },
			"tui.select.pageUp": { defaultKeys: "pageUp" },
			"tui.select.pageDown": { defaultKeys: "pageDown" },
			"tui.select.confirm": { defaultKeys: "enter" },
			"app.tools.expand": { defaultKeys: "ctrl+o" },
		});
		const pi = createPiFake();
		const baseContext = createContext(suiteDir, [], {
			mode: "tui",
			custom: async (factory: unknown) => {
				screen = (
					factory as (
						tui: TUI,
						theme: Theme,
						keybindings: KeybindingsManager,
						done: () => void,
					) => ManagementScreen
				)(tui, theme, keybindings, () => undefined);
				return undefined;
			},
		});
		const ctx = {
			...baseContext,
			sessionManager: parent,
		} as ExtensionContext;
		const continueSpy = spyOn(
			InvocationSupervisor.prototype,
			"continue",
		).mockResolvedValue({
			invocationId: "B-continuation",
			runtimeLeaseId: "B-continuation-lease",
			childPiSessionId: visibleSession.childPiSessionId,
			childSessionDir: visibleSession.childSessionDir,
			childSessionFile: visibleSession.childSessionFile,
		});
		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const command = pi.commands.find(({ name }) => name === "subagents");
			await command?.handler("", ctx);
			if (screen === undefined) {
				throw new Error("management screen was not constructed");
			}
			const selectedScreen = screen;
			await Promise.resolve();
			await Promise.resolve();
			screen.handleInput("\u001b[C");
			/** Waits for the public SessionManager snapshot without assuming storage latency. */
			const renderLoadedConversation = async (
				deadlineMs: number,
			): Promise<string> => {
				const renderedConversation = selectedScreen.render(100).join("\n");
				if (
					renderedConversation.includes("C completed") ||
					Date.now() >= deadlineMs
				) {
					return renderedConversation;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
				return renderLoadedConversation(deadlineMs);
			};
			const rendered = await renderLoadedConversation(Date.now() + 5_000);
			screen.setEditorText("message selected B");
			screen.handleInput("\t");
			screen.handleInput("\t");
			screen.handleInput("\r");
			await Promise.resolve();
			await Promise.resolve();
			const descendantRouteCode = await getTool(pi, "subagent_steer")
				.execute(
					"steer-hidden-C",
					{
						sessionId: hiddenSession.key.ownerLocalSessionId,
						prompt: "route C",
					},
					undefined,
					undefined,
					ctx,
				)
				.then(() => "unexpected_success")
				.catch((error: unknown) => readCode(readFailureDetails(error)));

			expect({
				selected: screen.getSelectedStableKey(),
				rendered,
				descendantRouteCode,
				continuedSessionKey: continueSpy.mock.calls[0]?.[0].key,
				continuedPrompt: continueSpy.mock.calls[0]?.[1],
				continueCalls: continueSpy.mock.calls.length,
			}).toEqual({
				selected: projectionStableKey(visibleSession.key),
				rendered: expect.stringContaining("C completed"),
				descendantRouteCode: "not_owner",
				continuedSessionKey: visibleSession.key,
				continuedPrompt: "message selected B",
				continueCalls: 1,
			});
			expect(rendered).toContain("Hidden C");
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		} finally {
			continueSpy.mockRestore();
			screen?.dispose();
		}
	});

	test("opens one management screen from both TUI entries", async () => {
		// Purpose: the command and shortcut must share one full-terminal factory only in interactive TUI mode.
		// Inputs and expected output: /subagents and Ctrl+Alt+S pass the same component factory and exact overlay sizing while an empty Agents row stays hidden.
		// Edge case: a separate non-interactive runtime registers no management entry and constructs no custom screen.
		// Dependencies: public Pi command, shortcut, lifecycle, and ctx.ui.custom contracts.
		// ARRANGE: create separate interactive and RPC runtimes with observable UI entry points.
		const tuiCustomCalls: unknown[][] = [];
		const tuiWidgetCalls: unknown[][] = [];
		const tuiPi = createPiFake();
		const tuiContext = createContext(suiteDir, [], {
			mode: "tui",
			custom: async (...args: unknown[]) => {
				tuiCustomCalls.push(args);
				return undefined;
			},
			setWidget: (...args: unknown[]) => tuiWidgetCalls.push(args),
		});
		await subagents(tuiPi);
		await tuiPi.emit("session_start", { type: "session_start" }, tuiContext);

		// ACT: invoke both TUI registrations, then start a separate non-interactive runtime.
		const command = tuiPi.commands.find(({ name }) => name === "subagents");
		const shortcut = tuiPi.shortcuts.find(
			({ shortcut: key }) => key === "ctrl+alt+s",
		);
		await command?.handler("", tuiContext);
		await shortcut?.handler(tuiContext);
		const rpcCustomCalls: unknown[][] = [];
		const rpcPi = createPiFake();
		const rpcContext = createContext(suiteDir, [], {
			mode: "rpc",
			custom: async (...args: unknown[]) => {
				rpcCustomCalls.push(args);
				return undefined;
			},
		});
		await subagents(rpcPi);
		await rpcPi.emit("session_start", { type: "session_start" }, rpcContext);

		// ASSERT: both interactive paths share one factory and exact overlay options while normal and RPC modes remain isolated.
		expect({
			commandRegistered: command !== undefined,
			shortcutRegistered: shortcut !== undefined,
			customCallCount: tuiCustomCalls.length,
			sameFactory:
				tuiCustomCalls[0]?.[0] !== undefined &&
				tuiCustomCalls[0]?.[0] === tuiCustomCalls[1]?.[0],
			overlayOptions: tuiCustomCalls.map((call) => call[1]),
			widgetVisible: tuiWidgetCalls.some((call) => call[1] !== undefined),
			rpcCommands: rpcPi.commands.length,
			rpcShortcuts: rpcPi.shortcuts.length,
			rpcCustomCalls: rpcCustomCalls.length,
		}).toEqual({
			commandRegistered: true,
			shortcutRegistered: true,
			customCallCount: 2,
			sameFactory: true,
			overlayOptions: [
				{
					overlay: true,
					overlayOptions: {
						width: "100%",
						maxHeight: "100%",
						margin: 0,
					},
				},
				{
					overlay: true,
					overlayOptions: {
						width: "100%",
						maxHeight: "100%",
						margin: 0,
					},
				},
			],
			widgetVisible: false,
			rpcCommands: 0,
			rpcShortcuts: 0,
			rpcCustomCalls: 0,
		});
		await tuiPi.emit(
			"session_shutdown",
			{ type: "session_shutdown" },
			tuiContext,
		);
		await rpcPi.emit(
			"session_shutdown",
			{ type: "session_shutdown" },
			rpcContext,
		);
	});

	test("registers inert subagent tools when explicitly disabled", async () => {
		// Purpose: disabled configuration must keep early tool definitions stable without initializing runtime behavior.
		// Input and expected output: enabled false registers four tools and execution returns start_failed.
		// Edge case: maxDepth is omitted because disabled configuration cannot execute a runtime operation.
		// Dependencies: suite-owned Subagents config file and stable registered execution callbacks.
		const configDir = join(suiteDir, "run-subagent");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ enabled: false }),
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir);
		await subagents(pi);
		const code = await getTool(pi, "subagent_wait")
			.execute(
				"disabled-wait",
				{ sessionIds: [1], timeout: 1 },
				undefined,
				undefined,
				ctx,
			)
			.then(() => "normal")
			.catch((error: unknown) => readCode(readFailureDetails(error)));

		expect({ tools: pi.tools.map((tool) => tool.name).sort(), code }).toEqual({
			tools: [
				"subagent_query",
				"subagent_start",
				"subagent_steer",
				"subagent_wait",
			],
			code: "start_failed",
		});
	});
});

/** Restores one optional process environment value after a test. */
function restoreEnvironment(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
		return;
	}
	process.env[name] = value;
}

describe("subagents entry with a launched subagent", () => {
	test("registers flag subagent and fills the selected-agent slot at session start", async () => {
		// Purpose: run-subagent owns flag --subagent and applies the named definition to the root process.
		// Input and expected output: flag Worker selects the definition of type subagent and the slot holds its ID, tools, and callable agents.
		// Edge case: the definition names no model, so the session model stays.
		// Dependencies: suite agent registry, production composition, and root runtime creation.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Helper.md"),
			"---\ndescription: Helper\ntype: subagent\n---\nHelper prompt",
		);
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ndescription: Worker\ntype: subagent\ntools:\n  - subagent_start\nagents:\n  - Helper\n---\nWorker prompt",
		);
		const pi = createPiFake({ flags: new Map([["subagent", "Worker"]]) });
		const ctx = createContext(suiteDir, [], { model: TEST_MODEL });
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);

		const composition = getAgentRuntimeComposition(pi);
		expect(pi.registeredFlags).toEqual(["subagent"]);
		expect(composition.getLaunchedSubagentId()).toBe("Worker");
		expect(composition.getSelectedAgentContribution()).toMatchObject({
			prompt: "Worker prompt",
			agent: { id: "Worker", tools: ["subagent_start"], agents: ["Helper"] },
		});
		await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
	});

	/** Simulates the parent IPC boundary and restores process state after a worker case. */
	function connectStartupWorker(file: string, pattern: string) {
		const env = {
			[AGENT_ID_ENV]: "Worker",
			[SUBAGENT_AGENT_FILE_ENV]: file,
			[TOOL_PATTERNS_ENV]: JSON.stringify([pattern]),
			[SUBAGENT_RUNTIME_LEASE_ENV]: "worker-startup-lease",
			[SUBAGENT_OWNER_SESSION_ENV]: "owner-pi",
		};
		const previousEnv = Object.keys(env).map(
			(key) => [key, process.env[key]] as const,
		);
		Object.assign(process.env, env);
		const previousSend = process.send;
		const previousConnected = Object.getOwnPropertyDescriptor(
			process,
			"connected",
		);
		const originalListeners = process.listeners("message");
		const readyMessages: unknown[] = [];
		Object.defineProperty(process, "connected", {
			configurable: true,
			value: true,
		});
		Reflect.set(
			process,
			"send",
			(raw: unknown, callback: (error: null) => void) => {
				const message = parseWireMessage(raw);
				if (message?.kind === "subagents-ready") {
					readyMessages.push(message);
				}
				if (
					message?.kind === "subagents-request" &&
					message.request.operation === "owner_stopping"
				) {
					const { requestId, runtimeLeaseId } = message.request;
					process.emit("message", {
						kind: "subagents-response",
						source: "root",
						requestId,
						runtimeLeaseId,
						succeeded: true,
						result: { acknowledged: true },
					});
				}
				callback(null);
				return true;
			},
		);
		return {
			readyMessages,
			restore: () => {
				for (const listener of process.listeners("message")) {
					if (!originalListeners.includes(listener)) {
						process.removeListener("message", listener);
					}
				}
				Reflect.set(process, "send", previousSend);
				if (previousConnected === undefined) {
					Reflect.deleteProperty(process, "connected");
				} else {
					Object.defineProperty(process, "connected", previousConnected);
				}
				for (const [key, value] of previousEnv) {
					restoreEnvironment(key, value);
				}
			},
		};
	}

	test.each(
		(["standalone", "worker"] as const).flatMap((surface) =>
			(
				["ready", "missing", "timed_out", "cancelled", "superseded"] as const
			).map((outcome) => [surface, outcome] as const),
		),
	)("settles a staged %s MCP launch as %s", async (surface, outcome) => {
		// MCP validation must finish before session initialization, IPC readiness, or input release.
		// Arrange
		const fixture = createTempDir("subagent-native-startup-");
		const file = join(fixture.path, "agent-selection", "agents", "Worker.md");
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(
			file,
			"---\ndescription: Worker\ntype: subagent\nmodel: { id: openai/test-model, thinking: low }\ntools: [mcp__docs__search]\n---\nWorker",
		);
		process.env[SUITE_DIR_ENV] = fixture.path;
		const toolName = "mcp__docs__search";
		const worker =
			surface === "worker" ? connectStartupWorker(file, toolName) : undefined;
		const pi =
			worker === undefined
				? createPiFake({ flags: new Map([["subagent", "Worker"]]) })
				: createPiFake();
		const pending = Promise.withResolvers<void>();
		const originalCatalog = pi.getAllTools;
		let connected = false;
		let shutdowns = 0;
		let thinking = "medium";
		Object.assign(pi, {
			getThinkingLevel: () => thinking,
			setThinkingLevel: (level: string) => {
				thinking = level;
			},
			getAllTools: () =>
				connected
					? [...originalCatalog(), { name: toolName }]
					: originalCatalog(),
			getCommands: () => [{ sourceInfo: { path: "builtin:mcp" } }],
			getMcpServers: () => [],
			getPendingNamespaces: () => [
				{ namespace: { name: "mcp__docs" }, ready: pending.promise },
			],
		});
		const ctx = createContext(fixture.path, [], {
			model: TEST_MODEL,
			shutdown: () => {
				shutdowns++;
			},
		});
		Object.assign(ctx, { isProjectTrusted: () => false });
		const auth = spyOn(ctx.modelRegistry, "getProviderAuth");
		const runtime = spyOn(ctx.sessionManager, "getSessionFile");
		const stderr = spyOn(process.stderr, "write").mockImplementation(
			() => true,
		);
		const timer = spyOn(globalThis, "setTimeout");
		const readinessDeadline = () =>
			timer.mock.calls.find(([, delay]) => delay === 10_000)?.[0];
		const exitTarget: ExitTarget = {
			exitCode: undefined,
			once: () => undefined,
		};
		try {
			// Act
			await subagents(pi, { exitTarget });
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const composition = getAgentRuntimeComposition(pi);
			const decision = composition.getPendingStartupDecision();
			const allowedAtSelection: boolean[] = [];
			pi.events.on(SELECTED_AGENT_CONTRIBUTION_CHANGE_EVENT, () => {
				allowedAtSelection.push(composition.isToolAllowed(toolName));
			});
			let inputReleased = false;
			let promptReleased = false;
			const prompt = pi
				.emit(
					"before_agent_start",
					{
						systemPrompt: "Base",
						systemPromptOptions: { sections: {} },
					},
					ctx,
				)
				.then(() => {
					promptReleased = true;
				});
			const input = pi.emit("input", { text: "task" }, ctx).then((result) => {
				inputReleased = true;
				return result;
			});
			await Promise.resolve();
			// Assert the stage is closed before discovery begins.
			expect(decision).toBeDefined();
			expect(inputReleased).toBe(false);
			expect(promptReleased).toBe(false);
			expect(worker?.readyMessages.length ?? 0).toBe(0);
			expect(readinessDeadline()).toBeUndefined();
			expect(composition.isToolAllowed("subagent_start")).toBe(false);
			expect(auth).not.toHaveBeenCalled();
			expect(runtime).not.toHaveBeenCalled();
			expect(thinking).toBe("medium");

			// Act on the discovery hook with a controlled namespace and deadline.
			if (outcome === "missing") {
				Object.assign(pi, { getCommands: () => [] });
			}
			const discovery = pi.emit(
				"resources_discover",
				{ type: "resources_discover" },
				ctx,
			);
			if (outcome === "ready") {
				connected = true;
				pending.resolve();
			} else if (outcome === "timed_out") {
				const expire = readinessDeadline();
				if (typeof expire !== "function") {
					throw new Error("native MCP readiness did not start its deadline");
				}
				expire();
			} else if (outcome === "cancelled") {
				await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			} else if (outcome === "superseded") {
				await pi.emit(
					"session_start",
					{ type: "session_start", reason: "new" },
					ctx,
				);
				expect(composition.getPendingStartupDecision()).not.toBe(decision);
				connected = true;
				pending.resolve();
			}
			// Assert the decision, gate, and runtime agree on the result.
			const fatal = outcome === "missing" || outcome === "timed_out";
			const issue =
				outcome === "timed_out"
					? `timed out waiting for native MCP tools matching ${toolName}`
					: `tool pattern ${toolName} did not match any available tool`;
			if (worker !== undefined && fatal) {
				await expect(discovery).rejects.toThrow(
					`agent Worker (${file}): ${issue}`,
				);
			} else {
				await discovery;
			}
			if (outcome === "superseded") {
				// The successor has not discovered resources; old discovery must not initialize it.
				expect(runtime).not.toHaveBeenCalled();
				expect(worker?.readyMessages.length ?? 0).toBe(0);
				await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			}
			await prompt;
			const settledOutcome = outcome === "ready" ? "ready" : "cancelled";
			expect(await decision).toEqual({
				status: fatal ? "fatal" : settledOutcome,
			});
			const standaloneFailure = worker === undefined && fatal;
			expect(await input).toEqual(
				standaloneFailure ? [{ action: "handled" }] : [undefined],
			);
			expect(shutdowns).toBe(standaloneFailure ? 1 : 0);
			expect(allowedAtSelection).toEqual(
				worker === undefined && outcome === "ready" ? [true] : [],
			);
			expect(thinking).toBe(
				worker === undefined && outcome === "ready" ? "low" : "medium",
			);
			if (worker !== undefined) {
				expect(auth).not.toHaveBeenCalled();
				expect(worker.readyMessages).toHaveLength(outcome === "ready" ? 1 : 0);
				expect(composition.isToolAllowed(toolName)).toBe(outcome === "ready");
			} else if (outcome === "ready") {
				expect(auth).toHaveBeenCalledTimes(1);
				expect(runtime).toHaveBeenCalled();
				expect(composition.getSelectedAgentContribution()).toMatchObject({
					tools: [toolName],
					toolPatterns: [toolName],
				});
			} else {
				expect(auth).not.toHaveBeenCalled();
				expect(runtime).not.toHaveBeenCalled();
				if (fatal) {
					expect(stderr.mock.calls.flat().join("")).toContain(
						`[subagents] --subagent Worker (${file}): ${issue}`,
					);
				}
			}
		} finally {
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			timer.mockRestore();
			stderr.mockRestore();
			worker?.restore();
			process.env[SUITE_DIR_ENV] = suiteDir;
			fixture.remove();
		}
	});

	// Immediate rejections must gate workflow without changing standalone stderr or worker error delivery.
	test.each([
		"standalone",
		"worker",
	] as const)("publishes a fatal startup decision for an immediate %s rejection", async (surface) => {
		// Arrange
		const file = join(suiteDir, "agent-selection", "agents", "Worker.md");
		const definition =
			"---\ndescription: Worker\ntype: subagent\ntools: [%s]\n---\nWorker";
		writeFileSync(file, definition.replace("%s", "reed"));
		const worker =
			surface === "worker" ? connectStartupWorker(file, "reed") : undefined;
		const pi = worker
			? createPiFake()
			: createPiFake({ flags: new Map([["subagent", "Worker"]]) });
		const ctx = createContext(suiteDir, [], { model: TEST_MODEL });
		const stderr = spyOn(process.stderr, "write").mockImplementation(
			() => true,
		);
		const issue = "tool pattern reed did not match any available tool";
		const start = () =>
			pi.emit("session_start", { type: "session_start" }, ctx);
		const composition = getAgentRuntimeComposition(pi);
		const exitTarget: ExitTarget = {
			exitCode: undefined,
			once: () => undefined,
		};
		try {
			await subagents(pi, { exitTarget });

			// Act and assert: the same hook reports the rejection and publishes its terminal decision.
			if (worker) {
				await expect(start()).rejects.toEqual(
					new Error(`agent Worker (${file}): ${issue}`),
				);
				expect(worker.readyMessages).toEqual([]);
				expect(stderr).not.toHaveBeenCalled();
			} else {
				await start();
				expect(stderr.mock.calls).toEqual([
					[`[subagents] --subagent Worker (${file}): ${issue}\n`],
				]);
			}
			expect(await composition.getPendingStartupDecision()).toEqual({
				status: "fatal",
			});

			// Act: restart without shutdown, with a policy that needs no discovery.
			writeFileSync(file, definition.replace("%s", "subagent_start"));
			if (worker) {
				process.env[TOOL_PATTERNS_ENV] = JSON.stringify(["subagent_start"]);
			}
			await start();

			// Assert: startup succeeds without leaving the previous fatal decision published.
			expect(composition.getPendingStartupDecision()).toBeUndefined();
			if (worker) {
				expect(worker.readyMessages).toHaveLength(1);
			} else {
				expect(composition.getSelectedAgentContribution()?.agent?.id).toBe(
					"Worker",
				);
				expect(stderr).toHaveBeenCalledTimes(1);
			}
		} finally {
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			stderr.mockRestore();
			worker?.restore();
		}
	});

	test("leaves the selected-agent slot empty without the flag", async () => {
		// Purpose: processes without --subagent keep their behavior.
		// Input and expected output: no flag value leaves the slot empty and reports no launch.
		// Edge case: a definition of type subagent exists in the registry.
		// Dependencies: suite agent registry and production composition.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ndescription: Worker\ntype: subagent\n---\nWorker prompt",
		);
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], { model: TEST_MODEL });
		await subagents(pi);
		await pi.emit("session_start", { type: "session_start" }, ctx);

		const composition = getAgentRuntimeComposition(pi);
		expect(composition.getLaunchedSubagentId()).toBeUndefined();
		expect(composition.getSelectedAgentContribution()).toBeUndefined();
		await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
	});
});

describe("subagents entry with a failed launch", () => {
	/** Process stand-in that records exit listeners, so the test run keeps its own exit code. */
	function createExitTarget(): ExitTarget & { readonly listeners: unknown[] } {
		const listeners: unknown[] = [];
		return {
			listeners,
			exitCode: undefined,
			once: (_event: "exit", listener: () => void) => {
				listeners.push(listener);
			},
		};
	}

	/** Starts the extension for one launch and returns what the launcher can observe. */
	async function startLaunch(options: {
		readonly flags?: ReadonlyMap<string, boolean | string>;
		readonly config?: unknown;
		readonly providerAuth?: "resolved" | "missing" | "failing";
	}) {
		if (options.config !== undefined) {
			mkdirSync(join(suiteDir, "run-subagent"), { recursive: true });
			writeFileSync(
				join(suiteDir, "run-subagent", "config.json"),
				JSON.stringify(options.config),
			);
		}
		const shutdowns: number[] = [];
		const exitTarget = createExitTarget();
		const pi = createPiFake({ flags: options.flags ?? new Map() });
		const ctx = createContext(suiteDir, [], {
			model: TEST_MODEL,
			...(options.providerAuth === undefined
				? {}
				: { providerAuth: options.providerAuth }),
			shutdown: () => shutdowns.push(shutdowns.length),
		});
		const stderr = spyOn(process.stderr, "write").mockImplementation(
			() => true,
		);
		await subagents(pi, { exitTarget });
		return {
			pi,
			ctx,
			shutdowns,
			exitTarget,
			start: () => pi.emit("session_start", { type: "session_start" }, ctx),
			input: () => pi.emit("input", { text: "task" }, ctx),
			stderrText: () => stderr.mock.calls.flat().join(""),
			finish: async () => {
				await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
				stderr.mockRestore();
			},
		};
	}

	test("handles each input without a run and ends the process when the agent cannot be applied", async () => {
		// Purpose: the launcher gets the reason before any task runs, and the process ends with a nonzero code.
		// Input and expected output: an unknown ID writes the reason to stderr, requests one shutdown, marks a nonzero exit, and handles the input.
		// Edge case: the input handler of a failed launch answers each later input the same way.
		// Dependencies: suite agent registry, the gate, process stderr, and the exit target.
		// Arrange
		const launch = await startLaunch({
			flags: new Map([["subagent", "Missing"]]),
		});
		const runtime = spyOn(launch.ctx.sessionManager, "getSessionFile");
		// Act
		await launch.start();

		// Assert
		expect(runtime).not.toHaveBeenCalled();
		expect(await launch.input()).toEqual([{ action: "handled" }]);
		expect(await launch.input()).toEqual([{ action: "handled" }]);
		expect(launch.stderrText()).toContain("Missing");
		expect(launch.shutdowns).toHaveLength(1);
		expect(launch.exitTarget.listeners).toHaveLength(1);
		await launch.finish();
	});

	test("holds input that arrives before the session start settles", async () => {
		// Purpose: no input may run the agent before the definition is applied or has failed.
		// Input and expected output: an input before the session start stays pending, and it is handled after the failed application.
		// Edge case: the input arrives before the session start event.
		// Dependencies: suite agent registry and the gate.
		const launch = await startLaunch({
			flags: new Map([["subagent", "Missing"]]),
		});
		let answered = false;
		const early = launch.input().then((results) => {
			answered = true;
			return results;
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(answered).toBe(false);

		await launch.start();

		expect(await early).toEqual([{ action: "handled" }]);
		await launch.finish();
	});

	test.each([
		{
			name: "the model of the definition matches the session model and has no credentials",
			frontmatter: "model:\n  id: openai/test-model\n",
			providerAuth: "missing" as const,
			issue: "openai/test-model has no credentials",
		},
		{
			name: "the definition names no model and the session model has no credentials",
			frontmatter: "",
			providerAuth: "missing" as const,
			issue: "openai/test-model has no credentials",
		},
		{
			name: "the credential command of the provider fails",
			frontmatter: "model:\n  id: openai/test-model\n",
			providerAuth: "failing" as const,
			issue: "shell command: false",
		},
	])("handles input without a run when $name", async ({
		frontmatter,
		providerAuth,
		issue,
	}) => {
		// Purpose: a model without usable credentials must fail the launch at startup, not at the first prompt.
		// Input and expected output: stderr names the cause, one shutdown is requested, a nonzero exit is marked, the input is handled, and no agent is published.
		// Edge case: the model of the definition equals the session model, so Pi is not asked to switch models.
		// Dependencies: suite agent registry, fake model registry, the gate, and process stderr.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			`---\ndescription: Worker\ntype: subagent\n${frontmatter}---\nWorker prompt`,
		);
		const launch = await startLaunch({
			flags: new Map([["subagent", "Worker"]]),
			providerAuth,
		});
		await launch.start();

		expect(launch.stderrText()).toContain(issue);
		expect(launch.shutdowns).toHaveLength(1);
		expect(launch.exitTarget.listeners).toHaveLength(1);
		expect(await launch.input()).toEqual([{ action: "handled" }]);
		expect(
			getAgentRuntimeComposition(launch.pi).getSelectedAgentContribution(),
		).toBeUndefined();
		await launch.finish();
	});

	test("fails the launch when run-subagent is disabled by its configuration", async () => {
		// Purpose: a disabled run-subagent cannot apply the definition, so the launcher must not get an agent without it.
		// Input and expected output: the reason names the disabled configuration on stderr, one shutdown is requested, and the input is handled.
		// Edge case: the flag value names an existing definition.
		// Dependencies: suite config and agent registry, the gate, and process stderr.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ndescription: Worker\ntype: subagent\n---\nWorker prompt",
		);
		const launch = await startLaunch({
			flags: new Map([["subagent", "Worker"]]),
			config: { enabled: false },
		});
		await launch.start();

		expect(launch.stderrText()).toContain("disabled");
		expect(launch.shutdowns).toHaveLength(1);
		expect(await launch.input()).toEqual([{ action: "handled" }]);
		await launch.finish();
	});

	test("lets input run and ends nothing for a valid launch and for a process without the flag", async () => {
		// Purpose: only a failed launch changes the input and the exit of a process.
		// Input and expected output: a valid definition and an absent flag request no shutdown, mark no exit, and let each input continue.
		// Edge case: run-subagent is disabled without the flag, which fails nothing.
		// Dependencies: suite agent registry and config, and the gate.
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ndescription: Worker\ntype: subagent\n---\nWorker prompt",
		);
		const valid = await startLaunch({
			flags: new Map([["subagent", "Worker"]]),
		});
		await valid.start();
		expect(await valid.input()).not.toContainEqual({ action: "handled" });
		expect(valid.shutdowns).toEqual([]);
		expect(valid.exitTarget.listeners).toEqual([]);
		await valid.finish();

		const disabled = await startLaunch({ config: { enabled: false } });
		await disabled.start();
		expect(await disabled.input()).not.toContainEqual({ action: "handled" });
		expect(disabled.shutdowns).toEqual([]);
		expect(disabled.stderrText()).toBe("");
		await disabled.finish();
	});
});

/** Reads public failed-tool details from an execution error. */
function readFailureDetails(error: unknown): unknown {
	if (typeof error === "object" && error !== null && "details" in error) {
		return error.details;
	}
	return undefined;
}

/** Reads one stable code from untrusted failed-tool details. */
function readCode(value: unknown): string {
	if (
		typeof value === "object" &&
		value !== null &&
		"code" in value &&
		typeof value.code === "string"
	) {
		return value.code;
	}
	return "unexpected_failure";
}

/** Reads a normal result outcome without casting unvalidated details. */
function readOutcome(result: AgentToolResult<unknown> | undefined): unknown {
	const details = result?.details;
	if (typeof details === "object" && details !== null && "outcome" in details) {
		return details.outcome;
	}
	return undefined;
}

describe("M2 background wakeup, active count, query background, and wait detach", () => {
	const queryBackgroundConfig = {
		...DEFAULT_BACKGROUND_TASKS_CONFIG,
		tools: { subagent_query: { enabled: true } },
	};
	function writeWorkerAgent(): void {
		writeFileSync(
			join(suiteDir, "agent-selection", "agents", "Worker.md"),
			"---\ntype: subagent\ndescription: Worker\n---\nInstructions",
		);
	}

	function createAcceptance(id: string): InvocationAcceptance {
		return {
			invocationId: `inv-${id}`,
			runtimeLeaseId: `lease-${id}`,
			childPiSessionId: `child-${id}`,
			childSessionDir: suiteDir,
			childSessionFile: join(suiteDir, `child-${id}.jsonl`),
			modelId: "openai/test-model",
			thinking: "medium",
			contextWindow: 128_000,
		} as unknown as InvocationAcceptance;
	}

	test("delivers live root feedback with triggerTurn: true and configured deliverAs while keeping historical reconciliation silent", async () => {
		writeWorkerAgent();
		const parent = createPersistedSession(join(suiteDir, "hist-parent"), {
			id: "owner-pi",
			text: "seed",
		});
		const pendingSession: LogicalSession = {
			key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 9 },
			childPiSessionId: "hist-child",
			childSessionDir: join(suiteDir, "hist-child"),
			childSessionFile: join(suiteDir, "hist-child", "session.jsonl"),
			agentId: "Worker",
			taskName: "Historical task",
			creationOrder: 9,
			invocationId: "inv-hist",
			runtimeLeaseId: "lease-hist",
			invocationMetadata: TEST_INVOCATION_METADATA,
			state: "terminal-success",
		};
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: pendingSession,
		});
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "terminal",
			sessionKey: pendingSession.key,
			invocationId: pendingSession.invocationId,
			state: "terminal-success",
			disposition: "pending",
			feedback: {
				feedbackId: "fb-hist",
				invocationId: pendingSession.invocationId,
				sessionKey: pendingSession.key,
				status: "success",
				output: "historical output",
				presentation: {
					agentId: "Worker",
					taskName: "Historical task",
					invocationMetadata: TEST_INVOCATION_METADATA,
				},
			},
		});

		const pi = createPiFake();
		const bgCoordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			config: { ...DEFAULT_BACKGROUND_TASKS_CONFIG, deliverAs: "nextTurn" },
		});
		expect(bgCoordinator.getConfig().deliverAs).toBe("nextTurn");

		const ctx = {
			...createContext(suiteDir, [], {
				mode: "tui",
				authenticated: true,
				model: TEST_MODEL,
			}),
			sessionManager: parent,
		} as ExtensionContext;

		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		let startSeq = 0;
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance(String(++startSeq)));

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			// Historical reconciliation during session_start must keep triggerTurn: false
			expect(pi.sentMessages.length).toBe(1);
			expect(pi.sentMessages[0]).toEqual([
				expect.objectContaining({ customType: "subagents-feedback" }),
				{ triggerTurn: false, deliverAs: "steer" },
			]);

			await getTool(pi, "subagent_start").execute(
				"start-live",
				{ agentId: "Worker", taskName: "Live wakeup", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);

			if (capturedCoordinator === undefined) {
				throw new Error("expected coordinator");
			}
			await capturedCoordinator.observeInvocation({
				kind: "terminal",
				invocationId: "inv-1",
				status: "success",
				text: "live output",
			});

			await pi.emit("before_agent_start", {}, ctx);
			expect(pi.sentMessages.length).toBe(2);
			expect(pi.sentMessages[1]).toEqual([
				expect.objectContaining({ customType: "subagents-feedback" }),
				{ triggerTurn: true, deliverAs: "nextTurn" },
			]);
		} finally {
			registerOwnerSpy.mockRestore();
			startSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("buffers live callbacks during compaction, flushes in FIFO order, and suppresses on shutdown or stale runtime", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
		});

		const coordinators: SubagentCoordinator[] = [];
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			coordinators.push(this);
			return originalRegisterOwner.call(this, owner);
		});
		let startSeq = 0;
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance(String(++startSeq)));

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			await getTool(pi, "subagent_start").execute(
				"s1",
				{ agentId: "Worker", taskName: "Task 1", prompt: "go 1" },
				undefined,
				undefined,
				ctx,
			);
			await getTool(pi, "subagent_start").execute(
				"s2",
				{ agentId: "Worker", taskName: "Task 2", prompt: "go 2" },
				undefined,
				undefined,
				ctx,
			);

			await pi.emit("session_before_compact", {}, ctx);
			const coord1 = coordinators[0];
			if (coord1 === undefined) {
				throw new Error("expected coordinator 1");
			}
			await coord1.observeInvocation({
				kind: "terminal",
				invocationId: "inv-1",
				status: "success",
				text: "first",
			});
			await coord1.observeInvocation({
				kind: "terminal",
				invocationId: "inv-2",
				status: "success",
				text: "second",
			});

			expect(pi.sentMessages.length).toBe(0);

			await pi.emit("session_compact_failed", { aborted: true }, ctx);
			expect(pi.sentMessages.length).toBe(2);
			for (const sent of pi.sentMessages) {
				expect((sent as [unknown, unknown])[1]).toMatchObject({
					triggerTurn: false,
				});
			}
			expect(
				(pi.sentMessages[0] as [{ content: string }, unknown])[0].content,
			).toContain("first");
			expect(
				(pi.sentMessages[1] as [{ content: string }, unknown])[0].content,
			).toContain("second");

			// Start another session, buffer during compact, then replace runtime on session_start -> buffered callback must be suppressed
			await getTool(pi, "subagent_start").execute(
				"s3",
				{ agentId: "Worker", taskName: "Task 3", prompt: "go 3" },
				undefined,
				undefined,
				ctx,
			);
			await pi.emit("session_before_compact", {}, ctx);
			await coord1.observeInvocation({
				kind: "terminal",
				invocationId: "inv-3",
				status: "success",
				text: "stale",
			});
			await pi.emit("session_start", { type: "session_start" }, ctx);
			await pi.emit("session_compact", {}, ctx);
			expect(pi.sentMessages.length).toBe(2);

			// Late completion on old coord1 after session_start replacement is suppressed
			await coord1.observeInvocation({
				kind: "terminal",
				invocationId: "inv-3",
				status: "success",
				text: "late-stale",
			});
			expect(pi.sentMessages.length).toBe(2);

			// Shutdown also suppresses buffered callbacks
			const coord2 = coordinators[1];
			if (coord2 === undefined) {
				throw new Error("expected coordinator 2");
			}
			await getTool(pi, "subagent_start").execute(
				"s4",
				{ agentId: "Worker", taskName: "Task 4", prompt: "go 4" },
				undefined,
				undefined,
				ctx,
			);
			await pi.emit("session_before_compact", {}, ctx);
			await coord2.observeInvocation({
				kind: "terminal",
				invocationId: "inv-4",
				status: "success",
				text: "during-shutdown",
			});
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			await pi.emit("session_compact", {}, ctx);
			expect(pi.sentMessages.length).toBe(2);
		} finally {
			registerOwnerSpy.mockRestore();
			startSpy.mockRestore();
		}
	});

	test("publishes active count on RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL and unsubscribes on shutdown", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
		});

		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance("active-count"));

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			const queryCount = (): number => {
				const slot = { count: 0 };
				pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slot);
				return slot.count;
			};

			expect(queryCount()).toBe(0);

			await getTool(pi, "subagent_start").execute(
				"s1",
				{ agentId: "Worker", taskName: "Active task", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);
			expect(queryCount()).toBe(1);

			// Detached wait leaves session active (1) and drops wait count
			const waitResult = await getTool(pi, "subagent_wait").execute(
				"w1",
				{ sessionIds: [1], timeout: 60, background: true },
				undefined,
				undefined,
				ctx,
			);
			expect(readOutcome(waitResult)).toBe("backgrounded");
			expect(queryCount()).toBe(1);

			await capturedCoordinator?.observeInvocation({
				kind: "terminal",
				invocationId: "inv-active-count",
				status: "success",
				text: "finished",
			});
			expect(queryCount()).toBe(0);

			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			// After shutdown, listener must be unsubscribed (preset non-zero count stays untouched)
			const afterShutdownSlot = { count: 42 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, afterShutdownSlot);
			expect(afterShutdownSlot.count).toBe(42);
		} finally {
			registerOwnerSpy.mockRestore();
			startSpy.mockRestore();
		}
	});

	test("supports background: true and wait_seconds on subagent_query and delivers background-task-result", async () => {
		const child = createPersistedSession(join(suiteDir, "bg-query-child"), {
			id: "bg-query-child-pi",
			text: "child context",
		});
		const childFile = child.getSessionFile();
		if (childFile === undefined) {
			throw new Error("missing child file");
		}
		const parent = createPersistedSession(join(suiteDir, "bg-query-parent"), {
			id: "owner-pi",
			text: "owner context",
		});
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: {
				key: { ownerPiSessionId: "owner-pi", ownerLocalSessionId: 1 },
				childPiSessionId: child.getSessionId(),
				childSessionDir: join(suiteDir, "bg-query-child"),
				childSessionFile: childFile,
				agentId: "Worker",
				taskName: "Query target",
				creationOrder: 1,
				invocationId: "inv-q",
				runtimeLeaseId: "lease-q",
				invocationMetadata: TEST_INVOCATION_METADATA,
				state: "terminal-success",
			},
		});

		const pi = createPiFake();
		getOrCreateBackgroundTaskCoordinator(pi, { config: queryBackgroundConfig });
		const ctx = {
			...createContext(suiteDir, [], {
				mode: "tui",
				authenticated: true,
				model: TEST_MODEL,
			}),
			sessionManager: parent,
		} as ExtensionContext;

		let resolveQuery: ((msg: AssistantMessage) => void) | undefined;
		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "background query answer" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};

		await subagents(pi, {
			completeSimple: async (_model, _context, options) =>
				new Promise<AssistantMessage>((resolve, reject) => {
					resolveQuery = resolve;
					options?.signal?.addEventListener(
						"abort",
						() => {
							reject(options.signal?.reason ?? new Error("aborted"));
						},
						{ once: true },
					);
				}),
		});
		await pi.emit("session_start", { type: "session_start" }, ctx);

		try {
			const immediateResult = await getTool(pi, "subagent_query").execute(
				"q-bg",
				{ sessionId: 1, question: "What changed?", background: true },
				undefined,
				undefined,
				ctx,
			);
			const immediateTaskId = (immediateResult.details as { taskId: string })
				.taskId;
			expect(immediateTaskId).toStartWith("bg-");
			expect(immediateResult.details).toMatchObject({
				backgrounded: true,
				reason: "explicit",
			});
			expect(immediateResult.content).toEqual([
				{
					type: "text",
					text: JSON.stringify({ taskId: immediateTaskId }),
				},
			]);

			for (
				let attempt = 0;
				attempt < 20 && resolveQuery === undefined;
				attempt += 1
			) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(resolveQuery).toBeDefined();
			resolveQuery?.(response);
			await new Promise((resolve) => setTimeout(resolve, 20));

			const bgCallbacks = pi.sentMessages.filter(
				(entry) =>
					Array.isArray(entry) &&
					(entry[0] as { customType?: string }).customType ===
						BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			);
			expect(bgCallbacks).toHaveLength(1);
			expect(bgCallbacks[0]).toEqual([
				expect.objectContaining({
					customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
					details: expect.objectContaining({
						toolName: "subagent_query",
						status: "completed",
					}),
				}),
				{ triggerTurn: true, deliverAs: "steer" },
			]);

			// Async unknown_session failure when backgrounded delivers failed callback
			const errorBgResult = await getTool(pi, "subagent_query").execute(
				"q-bg-err",
				{ sessionId: 999, question: "Missing?", wait_seconds: 0 },
				undefined,
				undefined,
				ctx,
			);
			const errorTaskId = (errorBgResult.details as { taskId: string }).taskId;
			expect(errorTaskId).toStartWith("bg-");
			expect(errorBgResult.details).toMatchObject({
				backgrounded: true,
				reason: "explicit",
			});
			expect(errorBgResult.content).toEqual([
				{
					type: "text",
					text: JSON.stringify({ taskId: errorTaskId }),
				},
			]);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const allBgCallbacks = pi.sentMessages.filter(
				(entry) =>
					Array.isArray(entry) &&
					(entry[0] as { customType?: string }).customType ===
						BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			);
			expect(allBgCallbacks).toHaveLength(2);
			expect(allBgCallbacks[1]).toEqual([
				expect.objectContaining({
					details: expect.objectContaining({
						toolName: "subagent_query",
						status: "failed",
					}),
				}),
				{ triggerTurn: true, deliverAs: "steer" },
			]);

			// wait_seconds timeout transition moves slow query to background and delivers callback
			resolveQuery = undefined;
			const getResolver = () => resolveQuery;
			const timedResult = await getTool(pi, "subagent_query").execute(
				"q-timed",
				{ sessionId: 1, question: "Slow?", wait_seconds: 0.02 },
				undefined,
				undefined,
				ctx,
			);
			expect(timedResult.details).toMatchObject({
				backgrounded: true,
				reason: "timeout",
			});
			for (
				let attempt = 0;
				attempt < 20 && getResolver() === undefined;
				attempt += 1
			) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			getResolver()?.(response);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(
				pi.sentMessages.filter(
					(entry) =>
						Array.isArray(entry) &&
						(entry[0] as { customType?: string }).customType ===
							BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				),
			).toHaveLength(3);

			// Caller AbortSignal cancellation preserves exact reason
			const abortController = new AbortController();
			const abortReason = new Error("caller aborted query");
			const abortedQuery = getTool(pi, "subagent_query")
				.execute(
					"q-abort",
					{ sessionId: 1, question: "Abort me?" },
					abortController.signal,
					undefined,
					ctx,
				)
				.catch((error: unknown) => error);
			await new Promise((resolve) => setTimeout(resolve, 10));
			abortController.abort(abortReason);
			expect(await abortedQuery).toBe(abortReason);
		} finally {
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("subagent_wait preserves explicit timeout against global waitTimeoutSeconds, detaches on wait_seconds and Ctrl+B without stopping children", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		const bgCoordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			config: {
				...DEFAULT_BACKGROUND_TASKS_CONFIG,
				waitTimeoutSeconds: 0.02,
			},
		});
		let terminalHandler:
			| ((data: string) => { consume?: boolean } | undefined)
			| undefined;
		let unsubscribedCount = 0;
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
			onTerminalInput: (handler) => {
				terminalHandler = handler;
				return () => {
					unsubscribedCount += 1;
				};
			},
		});

		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance("wait-detach"));

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			await getTool(pi, "subagent_start").execute(
				"s1",
				{ agentId: "Worker", taskName: "Wait detach", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);

			// 1. Explicit timeout: 120 must NOT be cut short by global waitTimeoutSeconds (0.02s)
			const longWaitPromise = getTool(pi, "subagent_wait").execute(
				"w-explicit-timeout",
				{ sessionIds: [1], timeout: 120 },
				undefined,
				undefined,
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 60));
			expect(bgCoordinator.getActiveForegroundCount()).toBe(1);
			expect(bgCoordinator.getActiveBackgroundCount()).toBe(0);

			// 2. Ctrl+B while waiting detaches cleanly, consumes input, completes foreground without background-task-result
			if (terminalHandler === undefined) {
				throw new Error("expected onTerminalInput handler");
			}
			// Key release must be ignored
			expect(terminalHandler("\x1b[98;5:3u")).toBeUndefined();
			// Inside ui_prompt_start, Ctrl+B must be ignored
			await pi.emit("ui_prompt_start", {}, ctx);
			expect(terminalHandler("\x02")).toBeUndefined();
			await pi.emit("ui_prompt_end", {}, ctx);

			// Real Ctrl+B (\x02) triggers bgCoordinator.backgroundActiveForegroundTasks() and consumes via run-subagent
			bgCoordinator.backgroundActiveForegroundTasks();
			expect(terminalHandler("\x02")).toEqual({ consume: true });

			const ctrlBResult = await longWaitPromise;
			expect(readOutcome(ctrlBResult)).toBe("backgrounded");
			expect(ctrlBResult.details).toMatchObject({
				outcome: "backgrounded",
				reason: "manual",
			});
			expect(bgCoordinator.getActiveForegroundCount()).toBe(0);
			expect(bgCoordinator.getActiveBackgroundCount()).toBe(0);

			// 3. Explicit wait_seconds detaches after timeout without stopping child
			const timedDetachResult = await getTool(pi, "subagent_wait").execute(
				"w-timed",
				{ sessionIds: [1], timeout: 60, wait_seconds: 0.03 },
				undefined,
				undefined,
				ctx,
			);
			expect(readOutcome(timedDetachResult)).toBe("backgrounded");
			expect(timedDetachResult.details).toMatchObject({
				outcome: "backgrounded",
				reason: "timeout",
			});

			// 4. Child completion still succeeds and emits subagents-feedback with triggerTurn: true (and 0 background-task-result)
			await capturedCoordinator?.observeInvocation({
				kind: "terminal",
				invocationId: "inv-wait-detach",
				status: "success",
				text: "survived detach",
			});

			expect(
				pi.sentMessages.filter(
					(entry) =>
						Array.isArray(entry) &&
						(entry[0] as { customType?: string }).customType ===
							BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				),
			).toHaveLength(0);
			expect(pi.sentMessages).toHaveLength(1);
			expect(pi.sentMessages[0]).toEqual([
				expect.objectContaining({ customType: "subagents-feedback" }),
				{ triggerTurn: true, deliverAs: "steer" },
			]);

			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			expect(unsubscribedCount).toBe(1);
		} finally {
			registerOwnerSpy.mockRestore();
			startSpy.mockRestore();
		}
	});

	test("worker process suppresses live wakeup, active count channel, and backgrounding", async () => {
		const previousChild = process.env[CHILD_AGENT_PROCESS_ENV];
		process.env[CHILD_AGENT_PROCESS_ENV] = CHILD_AGENT_PROCESS_ENV_VALUE;
		writeWorkerAgent();
		const child = createPersistedSession(join(suiteDir, "child-sync-child"), {
			id: "child-sync-child-pi",
			text: "child context",
		});
		const childFile = child.getSessionFile();
		if (childFile === undefined) {
			throw new Error("missing child file");
		}
		const parent = createPersistedSession(join(suiteDir, "child-sync-parent"), {
			id: "child-owner-pi",
			text: "owner context",
		});
		parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
			kind: "session-accepted",
			session: {
				key: { ownerPiSessionId: "child-owner-pi", ownerLocalSessionId: 1 },
				childPiSessionId: child.getSessionId(),
				childSessionDir: join(suiteDir, "child-sync-child"),
				childSessionFile: childFile,
				agentId: "Worker",
				taskName: "Saved child task",
				creationOrder: 1,
				invocationId: "inv-child-saved",
				runtimeLeaseId: "lease-child-saved",
				invocationMetadata: TEST_INVOCATION_METADATA,
				state: "terminal-success",
			},
		});
		const pi = createPiFake();
		const bgCoordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			config: {
				...queryBackgroundConfig,
				waitTimeoutSeconds: 0.01,
			},
		});
		const ctx = {
			...createContext(suiteDir, [], {
				mode: "tui",
				authenticated: true,
				model: TEST_MODEL,
			}),
			sessionManager: parent,
		} as ExtensionContext;
		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "child synchronous answer" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance("child-wait-sync"));

		try {
			await subagents(pi, {
				completeSimple: async () => response,
			});
			await pi.emit("session_start", { type: "session_start" }, ctx);
			const slot = { count: 7 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slot);
			expect(slot.count).toBe(7);

			// Child env must bypass backgrounding for subagent_query even when background: true / wait_seconds: 0
			const queryRes = await getTool(pi, "subagent_query").execute(
				"q-child-sync",
				{
					sessionId: 1,
					question: "Sync?",
					background: true,
					wait_seconds: 0,
				},
				undefined,
				undefined,
				ctx,
			);
			expect(queryRes.content[0]).toEqual({
				type: "text",
				text: "child synchronous answer",
			});
			expect(
				(queryRes.details as { backgrounded?: boolean } | undefined)
					?.backgrounded,
			).toBeUndefined();

			// Child env must bypass backgrounding for subagent_wait even when background: true / wait_seconds: 0
			await getTool(pi, "subagent_start").execute(
				"s-child-sync",
				{ agentId: "Worker", taskName: "Active child", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);
			const waitPromise = getTool(pi, "subagent_wait").execute(
				"w-child-sync",
				{
					sessionIds: [2],
					timeout: 5,
					background: true,
					wait_seconds: 0,
				},
				undefined,
				undefined,
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			await capturedCoordinator?.observeInvocation({
				kind: "terminal",
				invocationId: "inv-child-wait-sync",
				status: "success",
				text: "sync child done",
			});
			const waitRes = await waitPromise;
			expect(readOutcome(waitRes)).toBe("feedback");
			expect(bgCoordinator.getActiveBackgroundCount()).toBe(0);
			expect(
				pi.sentMessages.filter(
					(entry) =>
						Array.isArray(entry) &&
						(entry[0] as { customType?: string }).customType ===
							BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				),
			).toHaveLength(0);
		} finally {
			registerOwnerSpy.mockRestore();
			startSpy.mockRestore();
			if (previousChild === undefined) {
				delete process.env[CHILD_AGENT_PROCESS_ENV];
			} else {
				process.env[CHILD_AGENT_PROCESS_ENV] = previousChild;
			}
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("standalone subagent_wait supports Ctrl+B without BackgroundTaskCoordinator, validates unknown_session with background: true, honors per-tool waitTimeoutSeconds, and preserves Escape abort shutdown", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		let terminalHandler:
			| ((data: string) => { consume?: boolean } | undefined)
			| undefined;
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
			onTerminalInput: (handler) => {
				terminalHandler = handler;
				return () => undefined;
			},
		});
		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		let startSeq = 0;
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance(String(++startSeq)));
		const terminateSpy = spyOn(
			InvocationSupervisor.prototype,
			"terminateLease",
		).mockResolvedValue(undefined);

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			// unknown_session must still fail even when background: true
			const unknownCode = await getTool(pi, "subagent_wait")
				.execute(
					"w-unknown",
					{ sessionIds: [999], timeout: 30, background: true },
					undefined,
					undefined,
					ctx,
				)
				.then(() => "ok")
				.catch((error: unknown) => readCode(readFailureDetails(error)));
			expect(unknownCode).toBe("unknown_session");

			await getTool(pi, "subagent_start").execute(
				"s-standalone",
				{ agentId: "Worker", taskName: "Standalone Ctrl+B", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);
			const waitPromise = getTool(pi, "subagent_wait").execute(
				"w-standalone",
				{ sessionIds: [1], timeout: 60 },
				undefined,
				undefined,
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(terminalHandler?.("\x02")).toEqual({ consume: true });
			const standaloneRes = await waitPromise;
			expect(readOutcome(standaloneRes)).toBe("backgrounded");

			// Per-tool tools.subagent_wait.waitTimeoutSeconds triggers timed detach
			getOrCreateBackgroundTaskCoordinator(pi, {
				config: {
					...DEFAULT_BACKGROUND_TASKS_CONFIG,
					tools: { subagent_wait: { waitTimeoutSeconds: 0.02 } },
				},
			});
			const perToolRes = await getTool(pi, "subagent_wait").execute(
				"w-per-tool",
				{ sessionIds: [1], timeout: 60 },
				undefined,
				undefined,
				ctx,
			);
			expect(perToolRes.details).toMatchObject({
				outcome: "backgrounded",
				reason: "timeout",
			});

			// Escape/aborted agent_end still stops active subagents via recoverRootShutdown
			await pi.emit(
				"agent_end",
				{
					type: "agent_end",
					messages: [{ role: "assistant", stopReason: "aborted" }],
				},
				ctx,
			);
			expect(capturedCoordinator?.getActiveCount()).toBe(0);
			expect(terminateSpy).toHaveBeenCalledTimes(1);
		} finally {
			registerOwnerSpy.mockRestore();
			startSpy.mockRestore();
			terminateSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("prevents leaked RootRuntime, active-count listeners, and terminal listeners across in-flight session_shutdown and overlapping session_start calls", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		let activeCountListeners = 0;
		const originalEventsOn = pi.events.on.bind(pi.events);
		pi.events.on = ((
			channel: string,
			handler: (data: unknown) => void,
		): (() => void) => {
			const unsub = originalEventsOn(channel, handler);
			if (channel !== RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL) {
				return unsub;
			}
			activeCountListeners += 1;
			let released = false;
			return () => {
				if (!released) {
					released = true;
					activeCountListeners -= 1;
				}
				unsub();
			};
		}) as typeof pi.events.on;

		const terminalHandlers = new Set<
			(data: string) => { consume?: boolean } | undefined
		>();
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
			onTerminalInput: (handler) => {
				terminalHandlers.add(handler);
				return () => {
					terminalHandlers.delete(handler);
				};
			},
		});

		const gates: Array<() => void> = [];
		const originalReconstruct = SessionStore.prototype.reconstructActive;
		const reconstructSpy = spyOn(
			SessionStore.prototype,
			"reconstructActive",
		).mockImplementation(async function (this: SessionStore, writer) {
			await new Promise<void>((resolve) => {
				gates.push(resolve);
			});
			return originalReconstruct.call(this, writer);
		});

		try {
			await subagents(pi);

			// Scenario A: session_shutdown while session_start is in-flight
			const startA = pi.emit("session_start", { type: "session_start" }, ctx);
			for (let i = 0; i < 20 && gates.length < 1; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
			expect(gates.length).toBe(1);
			const shutdownA = pi.emit(
				"session_shutdown",
				{ type: "session_shutdown" },
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			gates[0]?.();
			await Promise.all([startA, shutdownA]);
			expect(activeCountListeners).toBe(0);
			expect(terminalHandlers.size).toBe(0);
			const slotA = { count: 99 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slotA);
			expect(slotA.count).toBe(99);

			// Scenario B: overlapping session_start #1 -> session_start #2 (#2 finishes before #1) -> session_shutdown
			const start1 = pi.emit("session_start", { type: "session_start" }, ctx);
			for (let i = 0; i < 20 && gates.length < 2; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
			expect(gates.length).toBe(2);
			const start2 = pi.emit("session_start", { type: "session_start" }, ctx);
			for (let i = 0; i < 20 && gates.length < 3; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
			expect(gates.length).toBe(3);
			// Resolve #2 first so it becomes active, then resolve stale #1 after it
			gates[2]?.();
			await start2;
			gates[1]?.();
			await start1;

			expect(activeCountListeners).toBe(1);
			expect(terminalHandlers.size).toBe(1);
			const slotB = { count: 99 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slotB);
			expect(slotB.count).toBe(0);

			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			expect(activeCountListeners).toBe(0);
			expect(terminalHandlers.size).toBe(0);
			const slotAfter = { count: 99 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slotAfter);
			expect(slotAfter.count).toBe(99);
		} finally {
			for (const release of gates) {
				release();
			}
			reconstructSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("coordinates single Ctrl+B across both subagent-first and bg-first listener orders with concurrent subagent_query and subagent_wait without leaking consume", async () => {
		writeWorkerAgent();
		let scenarioSeq = 0;

		const runScenario = async (options: {
			readonly listenerOrder: "subagent-first" | "bg-first";
			readonly taskOrder: "query-first" | "wait-first" | "wait-only";
		}): Promise<void> => {
			const scenarioId = ++scenarioSeq;
			const child = createPersistedSession(
				join(suiteDir, `ctrlb-child-${scenarioId}`),
				{
					id: `ctrlb-child-pi-${scenarioId}`,
					text: "child context",
				},
			);
			const childFile = child.getSessionFile();
			if (childFile === undefined) {
				throw new Error("missing child file");
			}
			const parent = createPersistedSession(
				join(suiteDir, `ctrlb-parent-${scenarioId}`),
				{
					id: `ctrlb-owner-pi-${scenarioId}`,
					text: "owner context",
				},
			);
			parent.appendCustomEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, {
				kind: "session-accepted",
				session: {
					key: {
						ownerPiSessionId: `ctrlb-owner-pi-${scenarioId}`,
						ownerLocalSessionId: 1,
					},
					childPiSessionId: child.getSessionId(),
					childSessionDir: join(suiteDir, `ctrlb-child-${scenarioId}`),
					childSessionFile: childFile,
					agentId: "Worker",
					taskName: "Concurrent child",
					creationOrder: 1,
					invocationId: `inv-ctrlb-saved-${scenarioId}`,
					runtimeLeaseId: `lease-ctrlb-saved-${scenarioId}`,
					invocationMetadata: TEST_INVOCATION_METADATA,
					state: "terminal-success",
				},
			});
			const pi = createPiFake();
			const bgCoordinator = getOrCreateBackgroundTaskCoordinator(pi, {
				config: queryBackgroundConfig,
			});
			const listeners: Array<
				(data: string) => { consume?: boolean } | undefined
			> = [];
			const registerBgListener = (): void => {
				listeners.push((data) => {
					if (
						data !== "\x02" ||
						!bgCoordinator.hasForegroundBackgroundableTasks()
					) {
						return undefined;
					}
					const moved = bgCoordinator.backgroundActiveForegroundTasks();
					return moved > 0 ? { consume: true } : undefined;
				});
			};
			const dispatchInput = (data: string): boolean => {
				for (const listener of listeners) {
					if (listener(data)?.consume) {
						return true;
					}
				}
				return false;
			};

			const ctx = {
				...createContext(suiteDir, [], {
					mode: "tui",
					authenticated: true,
					model: TEST_MODEL,
					onTerminalInput: (handler) => {
						listeners.push(handler);
						return () => {
							const idx = listeners.indexOf(handler);
							if (idx >= 0) {
								listeners.splice(idx, 1);
							}
						};
					},
				}),
				sessionManager: parent,
			} as ExtensionContext;

			let resolveQuery: ((msg: AssistantMessage) => void) | undefined;
			const response: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: TEST_MODEL.api,
				provider: TEST_MODEL.provider,
				model: TEST_MODEL.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			};

			let startSeq = 0;
			const startSpy = spyOn(
				InvocationSupervisor.prototype,
				"start",
			).mockImplementation(async () => createAcceptance(`ctrlb-${++startSeq}`));

			try {
				if (options.listenerOrder === "bg-first") {
					registerBgListener();
				}
				await subagents(pi, {
					completeSimple: async () =>
						new Promise<AssistantMessage>((resolve) => {
							resolveQuery = resolve;
						}),
				});
				await pi.emit("session_start", { type: "session_start" }, ctx);
				if (options.listenerOrder === "subagent-first") {
					registerBgListener();
				}

				await getTool(pi, "subagent_start").execute(
					"s-ctrlb",
					{ agentId: "Worker", taskName: "Concurrent", prompt: "go" },
					undefined,
					undefined,
					ctx,
				);

				let queryPromise: Promise<AgentToolResult<unknown>> | undefined;
				let waitPromise: Promise<AgentToolResult<unknown>> | undefined;
				if (options.taskOrder === "query-first") {
					queryPromise = getTool(pi, "subagent_query").execute(
						"q-conc",
						{ sessionId: 1, question: "Slow?" },
						undefined,
						undefined,
						ctx,
					);
					await new Promise((resolve) => setTimeout(resolve, 10));
					waitPromise = getTool(pi, "subagent_wait").execute(
						"w-conc",
						{ sessionIds: [2], timeout: 60 },
						undefined,
						undefined,
						ctx,
					);
				} else if (options.taskOrder === "wait-first") {
					waitPromise = getTool(pi, "subagent_wait").execute(
						"w-conc",
						{ sessionIds: [2], timeout: 60 },
						undefined,
						undefined,
						ctx,
					);
					await new Promise((resolve) => setTimeout(resolve, 10));
					queryPromise = getTool(pi, "subagent_query").execute(
						"q-conc",
						{ sessionId: 1, question: "Slow?" },
						undefined,
						undefined,
						ctx,
					);
				} else {
					waitPromise = getTool(pi, "subagent_wait").execute(
						"w-only",
						{ sessionIds: [2], timeout: 60 },
						undefined,
						undefined,
						ctx,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 20));

				const firstConsumed = dispatchInput("\x02");
				const secondSyncConsumed = dispatchInput("\x02");
				expect(firstConsumed).toBe(true);
				expect(secondSyncConsumed).toBe(false);

				const waitRes = await waitPromise;
				expect(waitRes.details).toMatchObject({
					outcome: "backgrounded",
					reason: "manual",
				});
				if (queryPromise !== undefined) {
					const queryRes = await queryPromise;
					expect(queryRes.details).toMatchObject({
						backgrounded: true,
						reason: "manual",
					});
					expect(bgCoordinator.getActiveBackgroundCount()).toBe(1);
					resolveQuery?.(response);
					await new Promise((resolve) => setTimeout(resolve, 15));
				}
				expect(bgCoordinator.getActiveForegroundCount()).toBe(0);
			} finally {
				resolveQuery?.(response);
				startSpy.mockRestore();
				await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			}
		};

		await runScenario({
			listenerOrder: "subagent-first",
			taskOrder: "query-first",
		});
		await runScenario({
			listenerOrder: "bg-first",
			taskOrder: "query-first",
		});
		await runScenario({
			listenerOrder: "bg-first",
			taskOrder: "wait-first",
		});
		await runScenario({
			listenerOrder: "bg-first",
			taskOrder: "wait-only",
		});
	});

	test("rejects tools awaiting resolveState during interrupted session_start (1C-A) and post-shutdown calls (1C-2) without resurrecting RootRuntime or leaking listeners", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		let activeCountListeners = 0;
		const originalEventsOn = pi.events.on.bind(pi.events);
		pi.events.on = ((
			channel: string,
			handler: (data: unknown) => void,
		): (() => void) => {
			const unsub = originalEventsOn(channel, handler);
			if (channel !== RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL) {
				return unsub;
			}
			activeCountListeners += 1;
			let released = false;
			return () => {
				if (!released) {
					released = true;
					activeCountListeners -= 1;
				}
				unsub();
			};
		}) as typeof pi.events.on;

		const terminalHandlers = new Set<
			(data: string) => { consume?: boolean } | undefined
		>();
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
			onTerminalInput: (handler) => {
				terminalHandlers.add(handler);
				return () => {
					terminalHandlers.delete(handler);
				};
			},
		});

		const gates: Array<() => void> = [];
		const originalReconstruct = SessionStore.prototype.reconstructActive;
		const reconstructSpy = spyOn(
			SessionStore.prototype,
			"reconstructActive",
		).mockImplementation(async function (this: SessionStore, writer) {
			if (gates.length === 0) {
				await new Promise<void>((resolve) => {
					gates.push(resolve);
				});
			}
			return originalReconstruct.call(this, writer);
		});
		const startSpy = spyOn(
			SubagentCoordinator.prototype,
			"start",
		).mockImplementation(async () => {
			throw new Error("SHOULD NOT START SUBAGENT AFTER SESSION_SHUTDOWN");
		});

		try {
			await subagents(pi);

			// Probe 1C-A: tools awaiting resolveState while session_start is suspended in createRootRuntime, interrupted by session_shutdown
			const startPromise = pi.emit(
				"session_start",
				{ type: "session_start" },
				ctx,
			);
			for (let i = 0; i < 20 && gates.length < 1; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
			expect(gates.length).toBe(1);

			const pendingStartTool = getTool(pi, "subagent_start").execute(
				"1ca-start",
				{ agentId: "Worker", taskName: "Post-shutdown start", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);
			const pendingWaitTool = getTool(pi, "subagent_wait").execute(
				"1ca-wait",
				{ sessionIds: [1], timeout: 5 },
				undefined,
				undefined,
				ctx,
			);
			const pendingQueryTool = getTool(pi, "subagent_query").execute(
				"1ca-query",
				{ sessionId: 1, question: "status?" },
				undefined,
				undefined,
				ctx,
			);

			const shutdownPromise = pi.emit(
				"session_shutdown",
				{ type: "session_shutdown" },
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			gates[0]?.();

			const [, , ...toolOutcomesA] = await Promise.all([
				startPromise,
				shutdownPromise,
				Promise.allSettled([
					pendingStartTool,
					pendingWaitTool,
					pendingQueryTool,
				]),
			]);
			for (const outcome of toolOutcomesA.flat()) {
				expect(outcome.status).toBe("rejected");
			}
			expect(startSpy).toHaveBeenCalledTimes(0);
			expect(activeCountListeners).toBe(0);
			expect(terminalHandlers.size).toBe(0);
			const slotA = { count: 99 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slotA);
			expect(slotA.count).toBe(99);

			// Probe 1C-2: tools invoked after a completed session_start -> session_shutdown cycle
			await pi.emit("session_start", { type: "session_start" }, ctx);
			expect(activeCountListeners).toBe(1);
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
			expect(activeCountListeners).toBe(0);
			expect(terminalHandlers.size).toBe(0);

			const toolOutcomes2 = await Promise.allSettled([
				getTool(pi, "subagent_start").execute(
					"1c2-start",
					{ agentId: "Worker", taskName: "After shutdown", prompt: "go" },
					undefined,
					undefined,
					ctx,
				),
				getTool(pi, "subagent_wait").execute(
					"1c2-wait",
					{ sessionIds: [1], timeout: 5 },
					undefined,
					undefined,
					ctx,
				),
				getTool(pi, "subagent_query").execute(
					"1c2-query",
					{ sessionId: 1, question: "status?" },
					undefined,
					undefined,
					ctx,
				),
			]);
			for (const outcome of toolOutcomes2) {
				expect(outcome.status).toBe("rejected");
			}
			expect(startSpy).toHaveBeenCalledTimes(0);
			expect(activeCountListeners).toBe(0);
			expect(terminalHandlers.size).toBe(0);
			const slot2 = { count: 99 };
			pi.events.emit(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, slot2);
			expect(slot2.count).toBe(99);
		} finally {
			for (const release of gates) {
				release();
			}
			startSpy.mockRestore();
			reconstructSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("pre-timer signal.abort() on subagent_wait cannot be overridden by wait_seconds detach or manualDetacher", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		const bgCoordinator = getOrCreateBackgroundTaskCoordinator(pi);
		let terminalHandler:
			| ((data: string) => { consume?: boolean } | undefined)
			| undefined;
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
			onTerminalInput: (handler) => {
				terminalHandler = handler;
				return () => {};
			},
		});

		const abortController = new AbortController();
		const abortReason = new DOMException("cancelled wait", "AbortError");
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance("abort-vs-detach"));
		const originalCancelWait = SubagentCoordinator.prototype.cancelWait;
		const cancelWaitSpy = spyOn(
			SubagentCoordinator.prototype,
			"cancelWait",
		).mockImplementation(async function (
			this: SubagentCoordinator,
			owner,
			execution,
			reason,
		) {
			// Delay only the abort-triggered cancelWait slightly so wait_seconds / manualDetacher race with it.
			if (reason === abortReason) {
				await new Promise((resolve) => setTimeout(resolve, 40));
			}
			return originalCancelWait.call(this, owner, execution, reason);
		});

		try {
			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);

			await getTool(pi, "subagent_start").execute(
				"s-abort-wait",
				{ agentId: "Worker", taskName: "Abort race", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);

			const waitPromise = getTool(pi, "subagent_wait")
				.execute(
					"w-abort-race",
					{ sessionIds: [1], timeout: 60, wait_seconds: 0.015 },
					abortController.signal,
					undefined,
					ctx,
				)
				.then(
					(result) => ({ kind: "resolved" as const, result }),
					(error: unknown) => ({ kind: "rejected" as const, error }),
				);

			// Wait until subagent_wait has entered runDetachableRootWait and armed the timer.
			for (
				let i = 0;
				i < 50 && bgCoordinator.getActiveForegroundCount() === 0;
				i += 1
			) {
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
			expect(bgCoordinator.getActiveForegroundCount()).toBe(1);

			// Abort before the 15ms wait_seconds timer fires while cancelWait is delayed.
			abortController.abort(abortReason);

			// Trigger manual Ctrl+B and wait past the 15ms timer while cancelWait is still pending.
			bgCoordinator.backgroundActiveForegroundTasks();
			terminalHandler?.("\x02");

			const outcome = await waitPromise;
			expect(outcome.kind).toBe("rejected");
			if (outcome.kind === "rejected") {
				expect(outcome.error).toBe(abortReason);
			}
			expect(cancelWaitSpy).toHaveBeenCalledTimes(1);
			expect(bgCoordinator.getActiveForegroundCount()).toBe(0);
			expect(bgCoordinator.getActiveBackgroundCount()).toBe(0);
		} finally {
			cancelWaitSpy.mockRestore();
			startSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("hides subagent_wait in interactive root sessions while preserving it in non-UI and child sessions", async () => {
		const suiteRoot = mkdtempSync(join(tmpdir(), "subagent-hide-wait-"));
		const previousSuiteDir = process.env["PI_AGENT_SUITE_DIR"];
		const previousChildFlag = process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"];
		process.env["PI_AGENT_SUITE_DIR"] = suiteRoot;
		delete process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"];

		const pi = createPiFake();
		let activeTools = [
			"subagent_start",
			"subagent_steer",
			"subagent_wait",
			"subagent_query",
		];
		pi.getActiveTools = () => [...activeTools];
		pi.setActiveTools = (names: string[]) => {
			activeTools = [...names];
		};

		const tuiCtx = createContext(suiteRoot, [], { mode: "tui" });
		const printCtx = createContext(suiteRoot, [], { mode: "print" });
		try {
			await subagents(pi as unknown as ExtensionAPI);
			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "startup" },
				tuiCtx,
			);
			expect(activeTools).toEqual([
				"subagent_start",
				"subagent_steer",
				"subagent_query",
			]);

			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "reload" },
				printCtx,
			);
			expect(activeTools).toEqual([
				"subagent_start",
				"subagent_steer",
				"subagent_wait",
				"subagent_query",
			]);

			process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"] = "1";
			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "reload" },
				tuiCtx,
			);
			expect(activeTools).toEqual([
				"subagent_start",
				"subagent_steer",
				"subagent_wait",
				"subagent_query",
			]);
		} finally {
			await pi.emit("session_shutdown", { type: "session_shutdown" }, tuiCtx);
			if (previousSuiteDir === undefined) {
				delete process.env["PI_AGENT_SUITE_DIR"];
			} else {
				process.env["PI_AGENT_SUITE_DIR"] = previousSuiteDir;
			}
			if (previousChildFlag === undefined) {
				delete process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"];
			} else {
				process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"] = previousChildFlag;
			}
			rmSync(suiteRoot, { recursive: true, force: true });
		}
	});

	test("keeps subagent_wait synchronous and rejects explicit background or wait_seconds in non-interactive mode (hasUI: false)", async () => {
		const suiteRoot = mkdtempSync(join(tmpdir(), "subagent-wait-non-ui-"));
		mkdirSync(join(suiteRoot, "agent-selection", "agents"), {
			recursive: true,
		});
		writeFileSync(
			join(suiteRoot, "agent-selection", "agents", "Worker.md"),
			"---\ntype: subagent\ndescription: Worker\n---\nInstructions",
		);
		const previousSuiteDir = process.env["PI_AGENT_SUITE_DIR"];
		process.env["PI_AGENT_SUITE_DIR"] = suiteRoot;
		const pi = createPiFake();
		getOrCreateBackgroundTaskCoordinator(pi, {
			config: {
				...DEFAULT_BACKGROUND_TASKS_CONFIG,
				tools: {
					...queryBackgroundConfig.tools,
					subagent_wait: { waitTimeoutSeconds: 0.01 },
				},
			},
		});
		const printCtx = createContext(suiteRoot, [], { mode: "print" });
		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockResolvedValue(createAcceptance("non-ui-1"));
		try {
			await subagents(pi as unknown as ExtensionAPI);
			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "startup" },
				printCtx,
			);
			expect(getTool(pi, "subagent_start").description).toBe(
				renderDescriptionSections(readPrompt("start-description.md"), false),
			);
			expect(getTool(pi, "subagent_steer").description).toBe(
				renderDescriptionSections(readPrompt("steer-description.md"), false),
			);
			const printWaitProps = (
				getTool(pi, "subagent_wait").parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			const printQueryProps = (
				getTool(pi, "subagent_query").parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(printWaitProps["background"]).toBeUndefined();
			expect(printWaitProps["wait_seconds"]).toBeUndefined();
			expect(printQueryProps["background"]).toBeUndefined();
			expect(printQueryProps["wait_seconds"]).toBeUndefined();
			await getTool(pi, "subagent_start").execute(
				"s-print-1",
				{ agentId: "Worker", taskName: "Non-UI wait", prompt: "go" },
				undefined,
				undefined,
				printCtx,
			);
			await expect(
				getTool(pi, "subagent_wait").execute(
					"w-print-bg",
					{ sessionIds: [1], timeout: 30, background: true },
					undefined,
					undefined,
					printCtx,
				),
			).rejects.toThrow("non-interactive");
			await expect(
				getTool(pi, "subagent_wait").execute(
					"w-print-wait",
					{ sessionIds: [1], timeout: 30, wait_seconds: 5 },
					undefined,
					undefined,
					printCtx,
				),
			).rejects.toThrow("non-interactive");

			// Sync subagent_wait (without background/wait_seconds) stays synchronous past 10ms waitTimeoutSeconds.
			const syncWaitPromise = getTool(pi, "subagent_wait").execute(
				"w-print-sync",
				{ sessionIds: [1], timeout: 30 },
				undefined,
				undefined,
				printCtx,
			);
			await new Promise((resolve) => setTimeout(resolve, 25));
			await capturedCoordinator?.observeInvocation({
				kind: "terminal",
				invocationId: "inv-non-ui-1",
				status: "success",
				text: "sync-print-done",
			});
			const syncWaitRes = await syncWaitPromise;
			expect(readOutcome(syncWaitRes)).toBe("feedback");
		} finally {
			startSpy.mockRestore();
			registerOwnerSpy.mockRestore();
			await pi.emit("session_shutdown", { type: "session_shutdown" }, printCtx);
			if (previousSuiteDir === undefined) {
				delete process.env["PI_AGENT_SUITE_DIR"];
			} else {
				process.env["PI_AGENT_SUITE_DIR"] = previousSuiteDir;
			}
			rmSync(suiteRoot, { recursive: true, force: true });
		}
	});

	test("freezes subagent feedback across earlier async session_before_compact and session_shutdown handlers", async () => {
		writeWorkerAgent();
		const pi = createPiFake();
		const bgCoordinator = getOrCreateBackgroundTaskCoordinator(pi);
		const ctx = createContext(suiteDir, [], {
			mode: "tui",
			authenticated: true,
			model: TEST_MODEL,
		});
		let capturedCoordinator: SubagentCoordinator | undefined;
		const originalRegisterOwner = SubagentCoordinator.prototype.registerOwner;
		const registerOwnerSpy = spyOn(
			SubagentCoordinator.prototype,
			"registerOwner",
		).mockImplementation(function (
			this: SubagentCoordinator,
			owner: OwnerIdentity,
		) {
			capturedCoordinator = this;
			return originalRegisterOwner.call(this, owner);
		});
		let seq = 0;
		const startSpy = spyOn(
			InvocationSupervisor.prototype,
			"start",
		).mockImplementation(async () => createAcceptance(`cross-ext-${++seq}`));

		try {
			// Register earlier async compaction & shutdown handlers before run-subagent loads.
			let releaseCompact!: () => void;
			const compactGate = new Promise<void>((resolve) => {
				releaseCompact = resolve;
			});
			let releaseShutdown!: () => void;
			const shutdownGate = new Promise<void>((resolve) => {
				releaseShutdown = resolve;
			});
			pi.on("session_before_compact", async () => {
				bgCoordinator.handleSessionBeforeCompact();
				await compactGate;
			});
			pi.on("session_shutdown", async () => {
				bgCoordinator.handleSessionShutdown();
				await shutdownGate;
			});

			await subagents(pi);
			await pi.emit("session_start", { type: "session_start" }, ctx);
			await getTool(pi, "subagent_start").execute(
				"s-cross-1",
				{ agentId: "Worker", taskName: "Cross compact", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);
			await getTool(pi, "subagent_start").execute(
				"s-cross-2",
				{ agentId: "Worker", taskName: "Cross shutdown", prompt: "go" },
				undefined,
				undefined,
				ctx,
			);

			// 1. Compaction starts in earlier handler; while it awaits, child 1 completes -> MUST buffer, not send!
			const compactPromise = pi.emit("session_before_compact", {}, ctx);
			await capturedCoordinator?.observeInvocation({
				kind: "terminal",
				invocationId: "inv-cross-ext-1",
				status: "success",
				text: "during-async-compact",
			});
			expect(
				pi.sentMessages.filter(
					(entry) =>
						Array.isArray(entry) &&
						(entry[1] as { triggerTurn?: boolean }).triggerTurn,
				),
			).toHaveLength(0);
			releaseCompact();
			await compactPromise;
			await pi.emit("session_compact", {}, ctx);
			expect(
				pi.sentMessages.filter(
					(entry) =>
						Array.isArray(entry) &&
						(entry[1] as { triggerTurn?: boolean }).triggerTurn,
				),
			).toHaveLength(1);

			// 2. Shutdown starts in earlier handler; while it awaits, child 2 completes -> MUST NOT dispatch wakeup!
			const shutdownPromise = pi.emit(
				"session_shutdown",
				{ type: "session_shutdown" },
				ctx,
			);
			await capturedCoordinator?.observeInvocation({
				kind: "terminal",
				invocationId: "inv-cross-ext-2",
				status: "success",
				text: "during-async-shutdown",
			});
			expect(
				pi.sentMessages.filter(
					(entry) =>
						Array.isArray(entry) &&
						(entry[1] as { triggerTurn?: boolean }).triggerTurn,
				),
			).toHaveLength(1);
			releaseShutdown();
			await shutdownPromise;
		} finally {
			startSpy.mockRestore();
			registerOwnerSpy.mockRestore();
		}
	});

	test("interactive root exposes only foreground subagent_query parameters by default", async () => {
		// Arrange
		writeWorkerAgent();
		const pi = createPiFake();
		const ctx = createContext(suiteDir, [], { mode: "tui" });
		getOrCreateBackgroundTaskCoordinator(pi);
		await subagents(pi as unknown as ExtensionAPI);

		try {
			// Act
			await pi.emit(
				"session_start",
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			const schema = getTool(pi, "subagent_query").parameters as unknown as {
				readonly properties: Record<string, unknown>;
			};

			// Assert
			expect(Object.keys(schema.properties).sort()).toEqual([
				"question",
				"sessionId",
			]);
		} finally {
			await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
		}
	});

	test("selects mode-specific descriptions and schemas for interactive root vs child process", async () => {
		writeWorkerAgent();
		const tuiPi = createPiFake();
		const tuiCtx = createContext(suiteDir, [], { mode: "tui" });
		getOrCreateBackgroundTaskCoordinator(tuiPi, {
			config: queryBackgroundConfig,
		});
		await subagents(tuiPi as unknown as ExtensionAPI);
		await tuiPi.emit(
			"session_start",
			{ type: "session_start", reason: "startup" },
			tuiCtx,
		);
		expect(getTool(tuiPi, "subagent_start").description).toBe(
			renderDescriptionSections(readPrompt("start-description.md"), true),
		);
		expect(getTool(tuiPi, "subagent_steer").description).toBe(
			renderDescriptionSections(readPrompt("steer-description.md"), true),
		);
		const tuiQueryProps = (
			getTool(tuiPi, "subagent_query").parameters as unknown as {
				readonly properties: Record<string, unknown>;
			}
		).properties;
		expect(tuiQueryProps["background"]).toBeDefined();
		expect(tuiQueryProps["wait_seconds"]).toBeDefined();
		await tuiPi.emit("session_shutdown", { type: "session_shutdown" }, tuiCtx);

		const prevChild = process.env[CHILD_AGENT_PROCESS_ENV];
		process.env[CHILD_AGENT_PROCESS_ENV] = CHILD_AGENT_PROCESS_ENV_VALUE;
		try {
			const childPi = createPiFake();
			await subagents(childPi as unknown as ExtensionAPI);
			expect(getTool(childPi, "subagent_start").description).toBe(
				renderDescriptionSections(readPrompt("start-description.md"), false),
			);
			expect(getTool(childPi, "subagent_steer").description).toBe(
				renderDescriptionSections(readPrompt("steer-description.md"), false),
			);
			const childWaitProps = (
				getTool(childPi, "subagent_wait").parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			const childQueryProps = (
				getTool(childPi, "subagent_query").parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(childWaitProps["background"]).toBeUndefined();
			expect(childWaitProps["wait_seconds"]).toBeUndefined();
			expect(childQueryProps["background"]).toBeUndefined();
			expect(childQueryProps["wait_seconds"]).toBeUndefined();
		} finally {
			restoreEnvironment(CHILD_AGENT_PROCESS_ENV, prevChild);
		}
	});
});
