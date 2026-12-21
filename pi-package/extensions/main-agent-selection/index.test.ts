import { describe, expect, jest, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { adaptPromptHandler } from "../../../test/support/prompt-handlers";
import { createTempDir } from "../../../test/support/temp-dir";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
import { CHILD_AGENT_PROCESS_ENV } from "../../shared/child-agent-environment";
import { DEFAULT_NATIVE_MCP_READINESS_TIMEOUT_MS } from "../../shared/native-mcp-readiness";
import { SUBAGENT_AGENT_ID_ENV } from "../../shared/subagent-environment";
import { publishWorkflowCatalogPolicy } from "../../shared/workflow-policy";
import mainAgentSelection from "./index";

describe("agent definition warnings", () => {
	test("writes startup warnings to stderr when the UI is unavailable", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await mkdir(join(agentDir, "agents"));
			const path = join(agentDir, "agents", "Broken.md");
			await writeFile(path, "---\ntype: worker\n---\n");
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(agentDir, undefined, [], false);
			const stderr = spyOn(process.stderr, "write").mockImplementation(
				() => true,
			);
			try {
				mainAgentSelection(pi);
				await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
				expect(stderr.mock.calls.flat().join("")).toContain(path);
				expect(stderr.mock.calls.flat().join("")).toContain("type");
				expect(ctx.notifications).toEqual([]);
				expect(await getHandler(pi, "input")({}, ctx)).toEqual({
					action: "continue",
				});
			} finally {
				stderr.mockRestore();
			}
		});
	});
	test("warns at session start and continues accepting input", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeSuiteAgent(agentDir, {
				id: "Valid",
				description: "Valid",
				body: "",
			});
			const path = join(
				agentDir,
				"agent-suite",
				"agent-selection",
				"agents",
				"Broken.md",
			);
			await writeFile(path, '---\ntools: [read,\n"bash"]\n---\n');
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(agentDir);
			mainAgentSelection(pi);
			await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
			expect(ctx.notifications).toHaveLength(1);
			expect(ctx.notifications[0]?.type).toBe("warning");
			expect(ctx.notifications[0]?.message).toContain(path);
			expect(ctx.notifications[0]?.message).toContain("indented");
			expect(await getHandler(pi, "input")({}, ctx)).toEqual({
				action: "continue",
			});
			const selectionContext = createCommandContext(agentDir, "Valid");
			await getCommand(pi, "agent").handler("", selectionContext);
			expect(
				selectionContext.customCalls[0]?.renderedLines.join("\n"),
			).toContain("Valid");
		});
	});
});

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const AGENT_SUITE_DIR_ENV = "PI_AGENT_SUITE_DIR";
const FRONTMATTER_AGENTS_KEY = "agents";
const FRONTMATTER_MODEL_KEY = "model";
const FRONTMATTER_TOOLS_KEY = "tools";
const FRONTMATTER_WORKFLOWS_KEY = "workflows";
const SELECTED_AGENT_STATE_HASH_ENCODING = "hex";

interface RegisteredHandler {
	readonly eventName: string;
	readonly handler: unknown;
}

type MainAgentSelectionFactory = typeof mainAgentSelection;

interface RegisteredCommandFake {
	readonly name: string;
	readonly description?: string;
	readonly handler: (args: string, ctx: unknown) => Promise<void>;
}

interface RegisteredShortcutFake {
	readonly shortcut: string;
	readonly description?: string;
	readonly handler: (ctx: unknown) => Promise<void> | void;
}

interface Notification {
	readonly message: string;
	readonly type: string | undefined;
}

interface ExtensionApiFake extends ExtensionAPI {
	readonly handlers: RegisteredHandler[];
	readonly commands: RegisteredCommandFake[];
	readonly shortcuts: RegisteredShortcutFake[];
	readonly setModelCalls: Model<Api>[];
	readonly thinkingCalls: string[];
	readonly activeToolCalls: string[][];
	readonly flagValues: Map<string, boolean | string>;
}

/** Inputs for isolated catalog observation and selection commits. */
interface ExtensionApiFakeOptions {
	/** Reads the live namespace list for readiness observation. */
	readonly pendingNamespaces?: ExtensionAPI["getPendingNamespaces"];
	/** Resolves when the fake model setter has started. */
	readonly modelStarted?: () => void;
	readonly setModelResult?: boolean | Promise<boolean>;
	readonly setModelResults?: readonly boolean[];
	readonly activeTools?: readonly string[];
	readonly allTools?: readonly string[];
	readonly flagValues?: ReadonlyMap<string, boolean | string>;
}

interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
}

interface CustomComponentFake {
	render(width: number): string[];
	invalidate(): void;
	handleInput?(data: string): void;
}

interface KeybindingsFake {
	matches(data: string, keybinding: string): boolean;
}

interface CommandContextFake {
	/** Reports whether project MCP configuration can be used. */
	isProjectTrusted(): boolean;
	isIdle(): boolean;
	readonly cwd: string;
	readonly hasUI?: boolean;
	readonly model: Model<Api> | undefined;
	readonly sessionManager: {
		getSessionId(): string;
		getSessionFile(): string | undefined;
	};
	readonly ui: {
		custom<T>(
			factory: (
				tui: { requestRender(): void },
				theme: { fg(color: string, text: string): string },
				keybindings: unknown,
				done: (result: T) => void,
			) => CustomComponentFake | Promise<CustomComponentFake>,
		): Promise<T>;
		notify(message: string, type?: string): void;
		setStatus(key: string, text: string | undefined): void;
	};
	readonly modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
	};
}

interface AgentFixture {
	readonly id: string;
	readonly description: string;
	readonly body: string;
	readonly type?: "main" | "subagent" | "both";
	readonly model?: { readonly id?: string; readonly thinking?: string };
	readonly tools?: readonly string[];
	readonly workflows?: readonly string[];
	readonly agents?: readonly string[];
}

/** Creates a strict manually controlled promise for lifecycle ordering tests. */
function createDeferred<T>(): Deferred<T> {
	let resolve: ((value: T) => void) | undefined;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	if (resolve === undefined) {
		throw new Error("failed to create deferred promise");
	}
	return { promise, resolve };
}

/** Creates the ExtensionAPI fake needed to observe command, shortcut, event, model, and tool calls. */
function createExtensionApiFake(
	options: ExtensionApiFakeOptions = {},
): ExtensionApiFake {
	const handlers: RegisteredHandler[] = [];
	const commands: RegisteredCommandFake[] = [];
	const shortcuts: RegisteredShortcutFake[] = [];
	const setModelCalls: Model<Api>[] = [];
	const thinkingCalls: string[] = [];
	const activeToolCalls: string[][] = [];
	const allToolNames = options.allTools ?? ["read", "bash", "edit", "write"];
	let currentActiveTools = [...(options.activeTools ?? allToolNames)];
	let currentThinkingLevel = "medium";
	const setModelResults = [...(options.setModelResults ?? [])];
	const flagValues = new Map<string, boolean | string>(
		options.flagValues ?? [],
	);

	return {
		handlers,
		commands,
		shortcuts,
		setModelCalls,
		thinkingCalls,
		activeToolCalls,
		flagValues,
		events: {
			emit(): void {},
			on(): () => void {
				return () => {};
			},
		},
		on(eventName: string, handler: unknown): void {
			handlers.push({
				eventName,
				handler: adaptPromptHandler(eventName, handler),
			});
		},
		registerCommand(
			name: string,
			options: {
				description?: string;
				handler: RegisteredCommandFake["handler"];
			},
		): void {
			commands.push(
				options.description === undefined
					? { name, handler: options.handler }
					: {
							name,
							description: options.description,
							handler: options.handler,
						},
			);
		},
		registerShortcut(
			shortcut: string,
			options: {
				description?: string;
				handler: RegisteredShortcutFake["handler"];
			},
		): void {
			shortcuts.push(
				options.description === undefined
					? { shortcut, handler: options.handler }
					: {
							shortcut,
							description: options.description,
							handler: options.handler,
						},
			);
		},
		async setModel(model: Model<Api>): Promise<boolean> {
			setModelCalls.push(model);
			options.modelStarted?.();
			return setModelResults.shift() ?? options.setModelResult ?? true;
		},
		setThinkingLevel(level: string): void {
			thinkingCalls.push(level);
			currentThinkingLevel = level;
		},
		setActiveTools(toolNames: string[]): void {
			currentActiveTools = [...toolNames];
			activeToolCalls.push(toolNames);
		},
		getAllTools() {
			return allToolNames.map((name) => ({
				name,
				description: name,
				parameters: {},
				sourceInfo: { path: "fake" },
			}));
		},
		getActiveTools(): string[] {
			return [...currentActiveTools];
		},
		getCommands() {
			return options.pendingNamespaces === undefined
				? []
				: [{ sourceInfo: { path: "builtin:mcp" } }];
		},
		getPendingNamespaces: options.pendingNamespaces ?? (() => []),
		getMcpServers: () => [],
		getThinkingLevel(): string {
			return currentThinkingLevel;
		},
		setLabel(): void {},
		registerFlag(
			name: string,
			flagOptions: {
				type: "boolean" | "string";
				default?: boolean | string;
				description?: string;
			},
		): void {
			if (flagOptions.default !== undefined && !flagValues.has(name)) {
				flagValues.set(name, flagOptions.default);
			}
		},
		getFlag(name: string): boolean | string | undefined {
			return flagValues.get(name);
		},
		modelRegistry: undefined,
	} as unknown as ExtensionApiFake;
}

/** Runs a test with isolated pi agent and subagent environment so state reads never touch real user files or child-process mode. */
async function withIsolatedAgentDir<T>(
	action: (agentDir: string) => Promise<T>,
): Promise<T> {
	const previousAgentDir = process.env[AGENT_DIR_ENV];
	const previousAgentSuiteDir = process.env[AGENT_SUITE_DIR_ENV];
	const previousSubagentAgentId = process.env[SUBAGENT_AGENT_ID_ENV];
	const previousChildMarker = process.env[CHILD_AGENT_PROCESS_ENV];
	const { path: agentDir, remove } = createTempDir("pi-main-agent-selection-");

	process.env[AGENT_DIR_ENV] = agentDir;
	delete process.env[AGENT_SUITE_DIR_ENV];
	delete process.env[SUBAGENT_AGENT_ID_ENV];
	delete process.env[CHILD_AGENT_PROCESS_ENV];
	try {
		return await action(agentDir);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env[AGENT_DIR_ENV];
		} else {
			process.env[AGENT_DIR_ENV] = previousAgentDir;
		}
		if (previousAgentSuiteDir === undefined) {
			delete process.env[AGENT_SUITE_DIR_ENV];
		} else {
			process.env[AGENT_SUITE_DIR_ENV] = previousAgentSuiteDir;
		}
		if (previousSubagentAgentId === undefined) {
			delete process.env[SUBAGENT_AGENT_ID_ENV];
		} else {
			process.env[SUBAGENT_AGENT_ID_ENV] = previousSubagentAgentId;
		}
		if (previousChildMarker === undefined) {
			delete process.env[CHILD_AGENT_PROCESS_ENV];
		} else {
			process.env[CHILD_AGENT_PROCESS_ENV] = previousChildMarker;
		}
		remove();
	}
}

/** Creates a fake model that can be resolved by provider/model ID. */
function createModel(provider: string, id: string): Model<Api> {
	return {
		provider,
		id,
		api: "fake-api",
		baseUrl: "https://example.test",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		name: `${provider}/${id}`,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_192,
	};
}

/** Writes one agent Markdown file with strict frontmatter and body. */
async function writeAgent(
	agentDir: string,
	agent: AgentFixture,
): Promise<void> {
	await writeAgentToDirectory(join(agentDir, "agents"), agent);
}

/** Writes one agent Markdown file into the agent-suite layout. */
async function writeSuiteAgent(
	agentDir: string,
	agent: AgentFixture,
): Promise<void> {
	await writeAgentToDirectory(
		join(agentDir, "agent-suite", "agent-selection", "agents"),
		agent,
	);
}

/** Writes one agent Markdown file into a project's local registry. */
async function writeProjectAgent(
	projectDir: string,
	agent: AgentFixture,
): Promise<void> {
	await writeAgentToDirectory(join(projectDir, ".pi", "agents"), agent);
}

/** Writes one agent Markdown file into a caller-selected directory. */
async function writeAgentToDirectory(
	agentsDir: string,
	agent: AgentFixture,
): Promise<void> {
	await mkdir(agentsDir, { recursive: true });
	const frontmatter: Record<string, unknown> = {
		description: agent.description,
		type: agent.type ?? "main",
	};
	if (agent.model !== undefined) {
		frontmatter[FRONTMATTER_MODEL_KEY] = agent.model;
	}
	if (agent.tools !== undefined) {
		frontmatter[FRONTMATTER_TOOLS_KEY] = agent.tools;
	}
	if (agent.workflows !== undefined) {
		frontmatter[FRONTMATTER_WORKFLOWS_KEY] = agent.workflows;
	}
	if (agent.agents !== undefined) {
		frontmatter[FRONTMATTER_AGENTS_KEY] = agent.agents;
	}

	const lines = [
		"---",
		...Object.entries(frontmatter).flatMap(([key, value]) => {
			if (Array.isArray(value)) {
				return value.length === 0
					? `${key}: []`
					: [`${key}:`, ...value.map((item) => `  - ${JSON.stringify(item)}`)];
			}
			if (typeof value === "object" && value !== null) {
				return [
					`${key}:`,
					...Object.entries(value).map(
						([childKey, childValue]) =>
							`  ${childKey}: ${JSON.stringify(childValue)}`,
					),
				];
			}

			return `${key}: ${JSON.stringify(value)}`;
		}),
		"---",
		agent.body,
	];

	await writeFile(join(agentsDir, `${agent.id}.md`), lines.join("\n"));
}

/** Creates keybinding behavior for custom component input tests. */
function createKeybindingsFake(
	overrides: Readonly<Record<string, string>> = {},
): KeybindingsFake {
	return {
		matches(data: string, keybinding: string): boolean {
			if (overrides[data] !== undefined) {
				return overrides[data] === keybinding;
			}

			return (
				(data === "\n" && keybinding === "tui.select.confirm") ||
				(data === "\u001b" && keybinding === "tui.select.cancel") ||
				(data === "\u001b[A" && keybinding === "tui.select.up") ||
				(data === "\u001b[B" && keybinding === "tui.select.down")
			);
		},
	};
}

/** Creates command context with observable selection and notifications. */
function createCommandContext(
	cwd: string,
	selected?: string,
	models: readonly Model<Api>[] = [],
	hasUI?: boolean,
	customInputs: readonly string[] = [],
	keybindings: KeybindingsFake = createKeybindingsFake(),
	sessionFile: string | undefined = join(cwd, "session.json"),
): CommandContextFake & {
	readonly notifications: Notification[];
	readonly customCalls: Array<{
		readonly renderedLines: readonly string[];
	}>;
	readonly customCompletions: unknown[];
	readonly statusCalls: Array<{
		readonly key: string;
		readonly text: string | undefined;
	}>;
} {
	const notifications: Notification[] = [];
	const customCalls: Array<{
		readonly renderedLines: readonly string[];
	}> = [];
	const statusCalls: Array<{
		readonly key: string;
		readonly text: string | undefined;
	}> = [];
	const customCompletions: unknown[] = [];

	return {
		cwd,
		isIdle: () => true,
		isProjectTrusted: () => false,
		model: models[0],
		sessionManager: {
			getSessionId: () => sessionFile ?? cwd,
			getSessionFile: () => sessionFile,
		},
		notifications,
		customCalls,
		customCompletions,
		statusCalls,
		...(hasUI !== undefined ? { hasUI } : {}),
		ui: {
			async custom<T>(
				factory: (
					tui: { requestRender(): void },
					theme: { fg(color: string, text: string): string },
					keybindings: unknown,
					done: (result: T) => void,
				) => CustomComponentFake | Promise<CustomComponentFake>,
			): Promise<T> {
				let result: T | undefined;
				const component = await factory(
					{ requestRender(): void {} },
					{ fg: (_color, text) => text },
					keybindings,
					(value) => {
						customCompletions.push(value);
						result = value;
					},
				);
				customCalls.push({ renderedLines: component.render(120) });
				for (const input of customInputs) {
					component.handleInput?.(input);
					customCalls.push({ renderedLines: component.render(120) });
				}
				return selected !== undefined ? (selected as T) : (result as T);
			},
			notify(message: string, type?: string): void {
				notifications.push({ message, type });
			},
			setStatus(key: string, text: string | undefined): void {
				statusCalls.push({ key, text });
			},
		},
		modelRegistry: {
			find(provider: string, modelId: string): Model<Api> | undefined {
				return models.find(
					(model) => model.provider === provider && model.id === modelId,
				);
			},
		},
	};
}

/** Returns the registered slash command from the fake API. */
function getCommand(pi: ExtensionApiFake, name: string): RegisteredCommandFake {
	const command = pi.commands.find(
		(registeredCommand) => registeredCommand.name === name,
	);
	if (command === undefined) {
		throw new Error(`expected ${name} command to be registered`);
	}

	return command;
}

/** Returns the registered shortcut from the fake API. */
function getShortcut(
	pi: ExtensionApiFake,
	shortcut: string,
): RegisteredShortcutFake {
	const registeredShortcut = pi.shortcuts.find(
		(item) => item.shortcut === shortcut,
	);
	if (registeredShortcut === undefined) {
		throw new Error(`expected ${shortcut} shortcut to be registered`);
	}

	return registeredShortcut;
}

/** Returns a registered handler and preserves shutdown delivery to all extensions. */
function getHandler(
	pi: ExtensionApiFake,
	eventName: string,
): (event: unknown, ctx: unknown) => unknown {
	if (eventName === "session_shutdown") {
		return async (event, ctx) => {
			for (const item of pi.handlers.filter(
				(item) => item.eventName === eventName,
			)) {
				if (typeof item.handler === "function") {
					await item.handler(event, ctx);
				}
			}
		};
	}
	const handler = pi.handlers.find(
		(item) => item.eventName === eventName,
	)?.handler;
	if (typeof handler !== "function") {
		throw new Error(`expected ${eventName} handler to be registered`);
	}

	return handler as (event: unknown, ctx: unknown) => unknown;
}

/** Returns the before-agent-start handler from the fake API. */
function getBeforeAgentStartHandler(
	pi: ExtensionApiFake,
): (event: unknown, ctx: unknown) => unknown {
	return getHandler(pi, "before_agent_start");
}

/** Writes main-agent-selection configuration into the isolated config directory. */
async function writeMainAgentSelectionConfig(
	agentDir: string,
	config: unknown,
): Promise<void> {
	await mkdir(join(agentDir, "config"), { recursive: true });
	await writeFile(
		join(agentDir, "config", "main-agent-selection.json"),
		JSON.stringify(config),
	);
}

/** Writes main-agent-selection configuration into the agent-suite layout. */
async function writeSuiteMainAgentSelectionConfig(
	agentDir: string,
	config: unknown,
): Promise<void> {
	const configDir = join(agentDir, "agent-suite", "agent-selection");
	await mkdir(configDir, { recursive: true });
	await writeFile(join(configDir, "config.json"), JSON.stringify(config));
}

/** Returns the hash-based selected-agent state file name for one normalized working directory. */
function selectedAgentStateFileName(cwd: string): string {
	return `${createHash("sha256").update(cwd).digest(SELECTED_AGENT_STATE_HASH_ENCODING)}.json`;
}

/** Writes selected-agent state into the legacy location used for fallback coverage. */
async function writeLegacySelectedAgentState(
	agentDir: string,
	cwd: string,
	state: unknown,
): Promise<void> {
	await writeSelectedAgentStateToDirectory(
		join(agentDir, "agent-selection", "state"),
		cwd,
		state,
	);
}

/** Writes selected-agent state into the suite location used by current storage. */
async function writeSuiteSelectedAgentState(
	agentDir: string,
	cwd: string,
	state: unknown,
): Promise<void> {
	await writeSelectedAgentStateToDirectory(
		join(agentDir, "agent-suite", "agent-selection", "state"),
		cwd,
		state,
	);
}

/** Writes selected-agent state into a caller-selected state directory. */
async function writeSelectedAgentStateToDirectory(
	stateDir: string,
	cwd: string,
	state: unknown,
): Promise<void> {
	await mkdir(stateDir, { recursive: true });
	await writeFile(
		join(stateDir, selectedAgentStateFileName(cwd)),
		typeof state === "string" ? state : JSON.stringify(state),
	);
}

/** Enables isolated runtime diagnostics so lifecycle tests can distinguish attempted from applied selection. */
async function enableRuntimeDiagnostics(agentDir: string): Promise<void> {
	const configDirectory = join(agentDir, "agent-suite", "agent-selection");
	await mkdir(configDirectory, { recursive: true });
	await writeFile(
		join(configDirectory, "config.json"),
		JSON.stringify({ diagnosticsEnabled: true }),
	);
}

/** Reads diagnostic event names appended by the isolated main-agent extension. */
async function readRuntimeDiagnosticEvents(
	agentDir: string,
): Promise<string[]> {
	const path = join(
		agentDir,
		"agent-suite",
		"agent-selection",
		"runtime-diagnostics.jsonl",
	);
	try {
		const content = await readFile(path, "utf8");
		return content
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as { readonly event?: unknown })
			.flatMap(({ event }) => (typeof event === "string" ? [event] : []));
	} catch (error) {
		if (isFileNotFoundError(error)) {
			return [];
		}
		throw error;
	}
}

/** Reads exact selected-state bytes so rejected lifecycle paths cannot rewrite equivalent JSON. */
async function readSelectedStateBytes(
	agentDir: string,
	cwd: string,
): Promise<Buffer> {
	return readFile(
		join(
			agentDir,
			"agent-suite",
			"agent-selection",
			"state",
			selectedAgentStateFileName(cwd),
		),
	);
}

/** Reads the only selected-agent state file written by a test. */
async function readOnlyStateFile(agentDir: string): Promise<unknown> {
	const suiteStateDir = join(
		agentDir,
		"agent-suite",
		"agent-selection",
		"state",
	);
	try {
		return await readOnlyStateFileFromDirectory(suiteStateDir);
	} catch (error) {
		if (!isFileNotFoundError(error)) {
			throw error;
		}
	}

	return readOnlyStateFileFromDirectory(
		join(agentDir, "agent-selection", "state"),
	);
}

/** Reads the only selected-agent state file from one state directory. */
async function readOnlyStateFileFromDirectory(
	stateDir: string,
): Promise<unknown> {
	const files = await readdir(stateDir);
	expect(files).toHaveLength(1);
	return JSON.parse(await readFile(join(stateDir, files[0] ?? ""), "utf8"));
}

/** Returns true when a filesystem error represents an absent file or directory. */
function isFileNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { readonly code?: unknown }).code === "ENOENT"
	);
}

/** Reads the only selected-agent state file written into the agent-suite layout. */
async function readOnlySuiteStateFile(agentDir: string): Promise<unknown> {
	const stateDir = join(agentDir, "agent-suite", "agent-selection", "state");
	const files = await readdir(stateDir);
	expect(files).toHaveLength(1);
	return JSON.parse(await readFile(join(stateDir, files[0] ?? ""), "utf8"));
}

/** Loads a fresh extension module instance, matching pi's hot session replacement loader behavior. */
async function importFreshMainAgentSelection(): Promise<MainAgentSelectionFactory> {
	const modulePath = `../../../pi-package/extensions/main-agent-selection/index.ts?fresh=${randomUUID()}`;
	const module = (await import(modulePath)) as {
		default: MainAgentSelectionFactory;
	};
	return module.default;
}

/** Creates a native namespace whose catalog registration the test controls. */
async function createNativeSelectionFixture(agentDir: string, cli = false) {
	const model = createModel("selection-test", "native");
	const names = ["read", "bash", "mcp__other__search"];
	const ready = createDeferred<void>();
	const observing = createDeferred<void>();
	let connecting = true;
	let waitStarted = false;
	await writeAgent(agentDir, {
		id: "native",
		description: "Uses native MCP",
		body: "Native agent",
		model: { id: "selection-test/native", thinking: "xhigh" },
		tools: ["read", "mcp__docs__*"],
	});
	const pi = createExtensionApiFake({
		allTools: names,
		pendingNamespaces: () => {
			waitStarted = true;
			observing.resolve();
			return connecting
				? [{ namespace: { name: "mcp__docs" }, ready: ready.promise }]
				: [];
		},
		flagValues: cli ? new Map([["agent", "native"]]) : new Map(),
	});
	const ctx = createCommandContext(agentDir, undefined, [model]);
	mainAgentSelection(pi);
	return {
		pi,
		ctx,
		observing: observing.promise,
		get waitStarted() {
			return waitStarted;
		},
		composition: getAgentRuntimeComposition(pi),
		settle(matched: boolean) {
			if (matched) {
				names.push("mcp__docs__search");
			}
			connecting = false;
			ready.resolve();
		},
	};
}

describe("main-agent-selection", () => {
	// Both CLI and disk restoration hold first input and deny tools until resources discovery runs.
	test.each([
		"flag",
		"persisted",
	])("stages %s native selection at startup", async (source) => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const fixture = await createNativeSelectionFixture(
				agentDir,
				source === "flag",
			);
			const { pi, ctx, composition, settle, observing } = fixture;
			if (source === "persisted") {
				await writeSuiteSelectedAgentState(agentDir, agentDir, {
					cwd: agentDir,
					activeAgentId: "native",
				});
			}

			// Act
			await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
			const decision = composition.getPendingStartupDecision();
			expect(decision).toBeDefined();
			expect(fixture.waitStarted).toBe(false);
			expect(pi.getActiveTools()).toEqual([]);
			expect(pi.setModelCalls).toEqual([]);
			let inputContinued = false;
			const input = Promise.resolve(getHandler(pi, "input")({}, ctx)).then(
				(result) => {
					inputContinued = true;
					return result;
				},
			);
			await Promise.resolve();
			expect(inputContinued).toBe(false);
			const discovery = getHandler(pi, "resources_discover")({}, ctx);
			await observing;
			settle(true);
			await discovery;

			// Assert
			expect(await decision).toEqual({ status: "ready" });
			expect(await input).toEqual({ action: "continue" });
			expect(composition.getSelectedAgentContribution()).toMatchObject({
				tools: ["read", "mcp__docs__search"],
				toolPatterns: ["read", "mcp__docs__*"],
			});
			expect(composition.isToolAllowed("mcp__other__search")).toBe(false);
			expect(pi.setModelCalls.map((model) => model.id)).toEqual(["native"]);
			expect(pi.thinkingCalls).toEqual(["xhigh"]);
		});
	});

	// Failed or timed-out discovery restores baseline without applying agent settings.
	test.each([
		"unmatched",
		"timeout",
	])("falls back after %s native startup", async (failure) => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const { pi, ctx, composition, settle, observing } =
				await createNativeSelectionFixture(agentDir, true);
			await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
			const decision = composition.getPendingStartupDecision();
			expect(decision).toBeDefined();

			// Act
			jest.useFakeTimers();
			try {
				const discovery = getHandler(pi, "resources_discover")({}, ctx);
				await observing;
				if (failure === "timeout") {
					jest.advanceTimersByTime(DEFAULT_NATIVE_MCP_READINESS_TIMEOUT_MS);
				} else {
					settle(false);
				}
				await discovery;
			} finally {
				jest.useRealTimers();
			}

			// Assert
			expect(await decision).toEqual({ status: "fallback" });
			expect(pi.setModelCalls).toEqual([]);
			expect(pi.thinkingCalls).toEqual([]);
			expect(composition.getSelectedAgentContribution()).toBeUndefined();
			expect(composition.isToolAllowed("mcp__other__search")).toBe(true);
			const issue =
				failure === "timeout"
					? "timed out waiting for native MCP tools matching mcp__docs__*"
					: "tool pattern mcp__docs__* did not match any available tool";
			expect(ctx.notifications).toEqual([
				{
					type: "warning",
					message: `[main-agent-selection] agent native (${join(agentDir, "agents", "native.md")}): ${issue}`,
				},
			]);
		});
	});

	// Each lifecycle or selection replacement aborts a hung startup wait and releases pending policy.
	test.each([
		"shutdown",
		"reload",
		"clear",
	])("cancels native startup on %s", async (replacement) => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const { pi, ctx, composition, observing } =
				await createNativeSelectionFixture(agentDir, true);
			await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
			const decision = composition.getPendingStartupDecision();
			expect(decision).toBeDefined();
			const discovery = getHandler(pi, "resources_discover")({}, ctx);
			await observing;

			// Act
			switch (replacement) {
				case "shutdown":
					await getHandler(pi, "session_shutdown")({ reason: "quit" }, ctx);
					break;
				case "reload":
					pi.flagValues.set("agent", "none");
					await getHandler(pi, "session_start")({ reason: "reload" }, ctx);
					expect(composition.getPendingStartupDecision()).toBeUndefined();
					break;
				case "clear":
					await getCommand(pi, "agent").handler("none", ctx);
					break;
			}
			await discovery;

			// Assert
			expect(await decision).toEqual({ status: "cancelled" });
			expect(composition.isToolAllowed("read")).toBe(true);
			expect(pi.setModelCalls).toEqual([]);
			expect(ctx.notifications).toEqual([]);
		});
	});

	// A later explicit command supersedes a live native selection without any stale model or state write.
	test.each([
		"other",
		"none",
	])("supersedes interactive native wait with /agent %s", async (replacement) => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const { pi, ctx, composition, settle, observing } =
				await createNativeSelectionFixture(agentDir);
			await writeAgent(agentDir, {
				id: "other",
				description: "Open agent",
				body: "Open agent",
			});
			const command = getCommand(pi, "agent");
			const first = command.handler("native", ctx);
			await Promise.race([observing, first]);
			expect(ctx.notifications).toEqual([]);

			// Act
			await command.handler(replacement, ctx);
			await first;
			settle(true);

			// Assert
			expect(pi.setModelCalls).toEqual([]);
			expect(pi.thinkingCalls).toEqual([]);
			expect(ctx.notifications).toEqual([]);
			expect(composition.isToolAllowed("mcp__other__search")).toBe(true);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: agentDir,
				activeAgentId: replacement === "none" ? null : replacement,
			});
		});
	});

	// Discovery completed during a run must defer committing until the next idle input.
	test("queues native selection when a run starts during discovery and clears it with none", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const { pi, ctx, composition, settle, observing } =
				await createNativeSelectionFixture(agentDir);
			await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
			let idle = true;
			const context = { ...ctx, isIdle: () => idle };
			const command = getCommand(pi, "agent");
			const selection = command.handler("native", context);
			await Promise.race([observing, selection]);
			expect(ctx.notifications).toEqual([]);

			// Act
			idle = false;
			settle(true);
			await selection;
			expect(pi.setModelCalls).toEqual([]);
			expect(composition.isToolAllowed("mcp__other__search")).toBe(true);
			idle = true;
			await getHandler(pi, "input")({}, context);

			// Assert
			expect(pi.setModelCalls.map((model) => model.id)).toEqual(["native"]);
			expect(composition.isToolAllowed("mcp__other__search")).toBe(false);
			await command.handler("none", context);
			expect(composition.isToolAllowed("mcp__other__search")).toBe(true);
		});
	});

	// Overlapping inputs must wait for whichever valid choice owns queued native readiness.
	test.each([
		"",
		"nonexistent",
		"replacement",
	])("holds overlapping inputs until the queued native policy applies once (command=%j)", async (selection) => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const { pi, ctx, composition, settle, observing } =
				await createNativeSelectionFixture(agentDir);
			await getHandler(pi, "session_start")({ reason: "startup" }, ctx);
			let idle = false;
			const context = { ...ctx, isIdle: () => idle };
			const input = getHandler(pi, "input");
			const command = getCommand(pi, "agent");
			await writeAgent(agentDir, {
				id: "replacement",
				description: "Uses only the native search tool",
				body: "Replacement agent",
				model: { id: "selection-test/native" },
				tools: ["mcp__docs__search"],
			});
			await command.handler("native", context);
			expect(await input({}, context)).toEqual({ action: "continue" });
			expect(composition.isToolAllowed("mcp__other__search")).toBe(true);

			// Act
			idle = true;
			const admissions: unknown[] = [];
			const submit = async () => {
				const result = await input({}, context);
				admissions.push({
					result,
					read: composition.isToolAllowed("read"),
					docs: composition.isToolAllowed("mcp__docs__search"),
					other: composition.isToolAllowed("mcp__other__search"),
				});
			};
			const first = submit();
			await observing;
			const second = submit();
			const replacementStarted = createDeferred<void>();
			const selecting =
				selection === ""
					? Promise.resolve()
					: command.handler(selection, {
							...context,
							isIdle: () => {
								replacementStarted.resolve();
								return idle;
							},
						});
			try {
				await Promise.race([replacementStarted.promise, selecting]);
				await new Promise<void>((resolve) => setImmediate(resolve));

				// Assert
				if (selection === "nonexistent") {
					expect(ctx.notifications.at(-1)).toMatchObject({
						type: "warning",
						message: expect.stringContaining("nonexistent"),
					});
				}
				expect(admissions).toEqual([]);
			} finally {
				settle(true);
				await Promise.all([first, second, selecting]);
			}
			const restricted = {
				result: { action: "continue" },
				read: selection !== "replacement",
				docs: true,
				other: false,
			};
			expect(admissions).toEqual([restricted, restricted]);
			expect(pi.setModelCalls.map((model) => model.id)).toEqual(["native"]);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: agentDir,
				activeAgentId: selection === "replacement" ? "replacement" : "native",
			});
		});
	});

	// Shutdown drops both admissions without applying the outgoing session's selection.
	test("handles inputs blocked by queued selection when the session shuts down", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const { pi, ctx, observing, settle } =
				await createNativeSelectionFixture(agentDir);
			const start = getHandler(pi, "session_start");
			await start({ reason: "startup" }, ctx);
			const input = getHandler(pi, "input");
			await getCommand(pi, "agent").handler("native", {
				...ctx,
				isIdle: () => false,
			});
			const first = input({}, ctx);
			await observing;
			const second = input({}, ctx);
			await Promise.resolve();

			// Act
			await getHandler(pi, "session_shutdown")({ reason: "quit" }, ctx);
			const results = await Promise.all([first, second]);
			settle(true);
			await start({ reason: "new" }, ctx);

			// Assert
			expect(results).toEqual([{ action: "handled" }, { action: "handled" }]);
			expect(pi.setModelCalls).toEqual([]);
			expect(pi.thinkingCalls).toEqual([]);
			await expect(readOnlyStateFile(agentDir)).rejects.toMatchObject({
				code: "ENOENT",
			});
			expect(await input({}, ctx)).toEqual({ action: "continue" });
		});
	});

	// Input queued behind the initial startup gate belongs to the starting session and must continue once startup completes.
	test("continues input submitted before the first session_start completes", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const pi = createExtensionApiFake({ activeTools: ["read"] });
			const ctx = createCommandContext(agentDir);
			mainAgentSelection(pi);
			const input = getHandler(pi, "input");
			const start = getHandler(pi, "session_start");

			// Act
			const pendingInput = input({}, ctx);
			await start({ reason: "startup" }, ctx);

			// Assert
			expect(await pendingInput).toEqual({ action: "continue" });
		});
	});

	// An entered model setter finishes before the next commit; its stale continuation is ignored.
	test("serializes a superseding clear behind an in-flight model setter", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const model = createModel("selection-test", "selected");
			await writeAgent(agentDir, {
				id: "selected",
				description: "Selected agent",
				body: "Selected agent",
				model: { id: "selection-test/selected", thinking: "xhigh" },
			});
			const entered = createDeferred<void>();
			const modelResult = createDeferred<boolean>();
			const pi = createExtensionApiFake({
				modelStarted: () => entered.resolve(),
				setModelResult: modelResult.promise,
			});
			const idleCheck = createDeferred<void>();
			const ctx = createCommandContext(agentDir, undefined, [model]);
			mainAgentSelection(pi);
			const command = getCommand(pi, "agent");
			const first = command.handler("selected", ctx);
			await entered.promise;

			// Act
			const composition = getAgentRuntimeComposition(pi);
			composition.setSelectedAgentContribution({
				prompt: "previous",
				agent: { id: "previous" },
			});
			const second = command.handler("none", {
				...ctx,
				isIdle: () => {
					idleCheck.resolve();
					return true;
				},
			});
			await idleCheck.promise;
			try {
				expect(composition.getSelectedAgentContribution()?.agent?.id).toBe(
					"previous",
				);
			} finally {
				modelResult.resolve(true);
				await Promise.all([first, second]);
			}

			// Assert
			expect(pi.thinkingCalls).toEqual([]);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBeUndefined();
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: agentDir,
				activeAgentId: null,
			});
		});
	});
	// The first input joins the restoration gate before the selected model is ready.
	test("waits for selected-agent restoration before continuing the first input", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const cwd = "/tmp/project";
			const model = createModel("selection-test", "selected");
			await writeSuiteAgent(agentDir, {
				id: "selected",
				description: "Selected agent",
				body: "Selected agent prompt",
				model: { id: "selection-test/selected", thinking: "xhigh" },
				tools: ["read"],
				workflows: [],
				agents: ["reviewer"],
			});
			await writeSuiteSelectedAgentState(agentDir, cwd, {
				cwd,
				activeAgentId: "selected",
			});

			const modelApplication = createDeferred<boolean>();
			const pi = createExtensionApiFake({
				setModelResult: modelApplication.promise,
				activeTools: ["read", "bash", "workflow_activate"],
				allTools: ["read", "bash", "workflow_activate"],
			});
			const ctx = createCommandContext(cwd, undefined, [model]);
			mainAgentSelection(pi);

			// Act: Pi starts the session before accepting input.
			const restoration = getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			let inputContinued = false;
			const input = Promise.resolve(
				getHandler(pi, "input")({ type: "input" }, ctx),
			).then((result) => {
				inputContinued = true;
				return result;
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(inputContinued).toBe(false);

			modelApplication.resolve(true);
			await restoration;

			// Assert
			expect(await input).toEqual({ action: "continue" });
			const beforeAgentStart = await getBeforeAgentStartHandler(pi)(
				{ type: "before_agent_start", systemPrompt: "Base prompt" },
				ctx,
			);
			const contribution =
				getAgentRuntimeComposition(pi).getSelectedAgentContribution();
			expect(beforeAgentStart).toBeDefined();
			expect(pi.getThinkingLevel()).toBe("xhigh");
			expect(pi.getActiveTools()).toEqual(["read"]);
			expect(contribution).toMatchObject({
				model: { id: "selection-test/selected", thinking: "xhigh" },
				tools: ["read"],
				agent: {
					id: "selected",
					tools: ["read"],
					workflows: [],
					agents: ["reviewer"],
				},
			});
		});
	});

	test("applies only the last busy selection before the next idle input", async () => {
		// Purpose: selection must keep the current run's model, thinking, tools, and agent unchanged.
		// Input/output: select A, queue B then C while busy, and apply C at the next idle input.
		// Edge cases: queued user input retains A; repeated idle input applies the pending selection only once.
		// Dependencies: isolated agent files, fake input events, and runtime composition.
		await withIsolatedAgentDir(async (agentDir) => {
			const models = [
				createModel("openai", "a"),
				createModel("openai", "b"),
				createModel("openai", "c"),
			];
			for (const id of ["a", "b", "c"]) {
				await writeAgent(agentDir, {
					id,
					description: id,
					body: "fixture",
					tools: id === "a" ? ["read"] : ["bash"],
					model: { id: `openai/${id}`, thinking: "high" },
				});
			}
			const pi = createExtensionApiFake();
			mainAgentSelection(pi);
			const ctx = createCommandContext(agentDir, undefined, models);
			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			const command = getCommand(pi, "agent");
			await command.handler("a", ctx);
			const initialCalls = {
				model: pi.setModelCalls.length,
				thinking: pi.thinkingCalls.length,
				tools: pi.activeToolCalls.length,
			};
			ctx.isIdle = () => false;
			await command.handler("b", ctx);
			await command.handler("c", ctx);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("a");
			expect({
				model: pi.setModelCalls.length,
				thinking: pi.thinkingCalls.length,
				tools: pi.activeToolCalls.length,
			}).toEqual(initialCalls);
			await getHandler(pi, "input")({ type: "input" }, ctx);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("a");
			ctx.isIdle = () => true;
			await getHandler(pi, "input")({ type: "input" }, ctx);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("c");
			expect(pi.setModelCalls.map(({ id }) => id)).toEqual(["a", "c"]);
			expect(pi.getActiveTools()).toEqual(["bash"]);
			await getHandler(pi, "input")({ type: "input" }, ctx);
			expect(pi.setModelCalls.map(({ id }) => id)).toEqual(["a", "c"]);
		});
	});

	test("keeps queued no-agent selection after shortcut cancellation", async () => {
		// Purpose: cancelling a shortcut must retain the pending no-agent request.
		// Input/output: active A then busy no-agent selection clears the contribution only at idle input.
		// Edge cases: cancelling another selector and an unknown ID retain the pending selection.
		// Dependencies: fake selector, isolated registry, and input lifecycle.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "a",
				description: "a",
				body: "fixture",
				tools: ["read"],
			});
			const pi = createExtensionApiFake();
			mainAgentSelection(pi);
			const ctx = createCommandContext(agentDir);
			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			await getCommand(pi, "agent").handler("a", ctx);
			ctx.isIdle = () => false;
			await getCommand(pi, "agent").handler("none", ctx);
			await getShortcut(pi, "ctrl+alt+a").handler(ctx);
			await getCommand(pi, "agent").handler("missing", ctx);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("a");
			ctx.isIdle = () => true;
			await getHandler(pi, "input")({ type: "input" }, ctx);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBeUndefined();
		});
	});

	test.each([
		"apply",
		"replace",
		"shutdown",
	])("handles deferred shortcut selection on %s", async (outcome) => {
		// Purpose: shortcuts and commands share one session-local pending selection.
		// Input/output: shortcut selects B while A works; idle input applies B, an idle command replaces it, or shutdown discards it.
		// Edge cases: the explicit current agent cancels a pending different choice; a closed session cannot leak that choice.
		// Dependencies: isolated definitions, selector fake, input and shutdown handlers.
		await withIsolatedAgentDir(async (agentDir) => {
			for (const id of ["a", "b"]) {
				await writeAgent(agentDir, { id, description: id, body: "fixture" });
			}
			const pi = createExtensionApiFake();
			mainAgentSelection(pi);
			const ctx = createCommandContext(agentDir, "b");
			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			await getCommand(pi, "agent").handler("a", ctx);
			ctx.isIdle = () => false;
			await getShortcut(pi, "ctrl+alt+a").handler(ctx);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("a");
			ctx.isIdle = () => true;
			if (outcome === "replace") {
				await getCommand(pi, "agent").handler("a", ctx);
			}
			if (outcome === "shutdown") {
				await getHandler(pi, "session_shutdown")({ reason: "quit" }, ctx);
			}
			await getHandler(pi, "input")({ type: "input" }, ctx);
			const selected =
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id;
			if (outcome === "shutdown") {
				expect(selected).toBeUndefined();
			} else {
				expect(selected).toBe(outcome === "apply" ? "b" : "a");
			}
		});
	});

	test("does not register agent command or shortcut when explicitly disabled", async () => {
		// Purpose: disabled main-agent-selection config must remove the selection command surface.
		// Input and expected output: enabled false leaves command and shortcut registries empty.
		// Edge case: missing agent files cannot mask config disablement.
		// Dependencies: this test uses an isolated agent directory and in-memory ExtensionAPI fake.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeMainAgentSelectionConfig(agentDir, { enabled: false });
			const pi = createExtensionApiFake();

			mainAgentSelection(pi);

			expect(pi.commands).toEqual([]);
			expect(pi.shortcuts).toEqual([]);
		});
	});

	test("uses agent-suite config before legacy main-agent-selection config", async () => {
		// Purpose: main-agent-selection must prefer suite-owned config over legacy config.
		// Input and expected output: suite config disables command and shortcut even when legacy config enables them.
		// Edge case: both config files exist, so precedence is observable.
		// Dependencies: this test uses isolated config files and an in-memory ExtensionAPI fake.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeMainAgentSelectionConfig(agentDir, { enabled: true });
			await writeSuiteMainAgentSelectionConfig(agentDir, { enabled: false });
			const pi = createExtensionApiFake();

			mainAgentSelection(pi);

			expect(pi.commands).toEqual([]);
			expect(pi.shortcuts).toEqual([]);
		});
	});

	test("fails startup when active main-agent-selection config cannot be read", async () => {
		// Purpose: active main-agent-selection config read errors must stop startup instead of silently enabling selection.
		// Input and expected output: suite config path that is a directory throws during extension loading.
		// Edge case: a valid legacy config exists but must not hide the unreadable suite config.
		// Dependencies: this test uses isolated suite and legacy config paths and an in-memory ExtensionAPI fake.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeMainAgentSelectionConfig(agentDir, { enabled: false });
			await mkdir(
				join(agentDir, "agent-suite", "agent-selection", "config.json"),
				{ recursive: true },
			);
			const pi = createExtensionApiFake();

			expect(() => mainAgentSelection(pi)).toThrow(
				"[main-agent-selection] failed to read agent-suite/agent-selection/config.json",
			);
		});
	});

	test("fails startup when active main-agent-selection config cannot be parsed", async () => {
		// Purpose: active main-agent-selection config errors must stop startup instead of silently enabling selection.
		// Input and expected output: malformed suite config throws during extension loading.
		// Edge case: a valid legacy config exists but must not hide the malformed suite config.
		// Dependencies: this test uses isolated suite and legacy config files and an in-memory ExtensionAPI fake.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeMainAgentSelectionConfig(agentDir, { enabled: false });
			const configDir = join(agentDir, "agent-suite", "agent-selection");
			await mkdir(configDir, { recursive: true });
			await writeFile(join(configDir, "config.json"), "{");
			const pi = createExtensionApiFake();

			expect(() => mainAgentSelection(pi)).toThrow(
				"[main-agent-selection] failed to parse agent-suite/agent-selection/config.json",
			);
		});
	});

	test("warns and continues startup when suite agents directory cannot be read without selected state", async () => {
		// Purpose: broken suite agent storage must warn and continue startup even when no agent is currently selected.
		// Input and expected output: non-directory suite agents path warns during session_start.
		// Edge case: no selected-agent state exists, so startup validation must not be state-dependent.
		// Dependencies: this test uses isolated suite storage and the session_start handler.
		await withIsolatedAgentDir(async (agentDir) => {
			const suiteAgentsPath = join(
				agentDir,
				"agent-suite",
				"agent-selection",
				"agents",
			);
			await mkdir(join(suiteAgentsPath, ".."), { recursive: true });
			await writeFile(suiteAgentsPath, "not a directory");
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			expect(
				ctx.notifications.some(
					(notification) =>
						notification.type === "warning" &&
						notification.message.includes("failed to read"),
				),
			).toBe(true);
			expect(await getHandler(pi, "input")({}, ctx)).toEqual({
				action: "continue",
			});
		});
	});

	test("warns and continues startup when suite agents directory cannot be read", async () => {
		// Purpose: a broken suite agents path must warn and continue startup instead of looking like no selected agent exists.
		// Input and expected output: selected state plus non-directory suite agents path warns during session_start.
		// Edge case: legacy agents exist but must not hide the suite directory read failure.
		// Dependencies: this test uses isolated state, suite storage, legacy agent files, and the session_start handler.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeLegacySelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "legacy-builder",
			});
			await writeAgent(agentDir, {
				id: "legacy-builder",
				description: "Legacy builder",
				body: "Legacy prompt",
			});
			const suiteAgentsPath = join(
				agentDir,
				"agent-suite",
				"agent-selection",
				"agents",
			);
			await mkdir(join(suiteAgentsPath, ".."), { recursive: true });
			await writeFile(suiteAgentsPath, "not a directory");
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			expect(
				ctx.notifications.some(
					(notification) =>
						notification.type === "warning" &&
						notification.message.includes("failed to read"),
				),
			).toBe(true);
			expect(await getHandler(pi, "input")({}, ctx)).toEqual({
				action: "continue",
			});
		});
	});

	test("warns and continues startup when a suite agent definition file cannot be read without selected state", async () => {
		// Purpose: broken suite agent files must warn and continue startup even when no agent is currently selected.
		// Input and expected output: directory named broken.md warns during session_start.
		// Edge case: no selected-agent state exists, so startup validation must not be state-dependent.
		// Dependencies: this test uses isolated suite storage and the session_start handler.
		await withIsolatedAgentDir(async (agentDir) => {
			await mkdir(
				join(agentDir, "agent-suite", "agent-selection", "agents", "broken.md"),
				{ recursive: true },
			);
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			expect(
				ctx.notifications.some(
					(notification) =>
						notification.type === "warning" &&
						notification.message.includes("failed to read"),
				),
			).toBe(true);
			expect(await getHandler(pi, "input")({}, ctx)).toEqual({
				action: "continue",
			});
		});
	});

	test("warns and continues startup when a suite agent definition file cannot be read", async () => {
		// Purpose: unreadable suite agent files must warn and continue startup instead of being skipped as malformed agents.
		// Input and expected output: selected state plus directory named broken.md warns during session_start.
		// Edge case: the entry has the .md suffix, so it would otherwise be treated as an agent definition.
		// Dependencies: this test uses isolated suite state and the session_start handler.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "broken",
			});
			await mkdir(
				join(agentDir, "agent-suite", "agent-selection", "agents", "broken.md"),
				{ recursive: true },
			);
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);
			expect(
				ctx.notifications.some(
					(notification) =>
						notification.type === "warning" &&
						notification.message.includes("failed to read"),
				),
			).toBe(true);
			expect(await getHandler(pi, "input")({}, ctx)).toEqual({
				action: "continue",
			});
		});
	});

	test("loads suite agents and writes selected-agent state under agent-suite", async () => {
		// Purpose: agent-selection must store its agent definitions and current selection under the suite root.
		// Input and expected output: /agent suite-builder loads the suite agent and writes cwd plus activeAgentId into suite state.
		// Edge case: no legacy agent files exist, so suite agent loading is required.
		// Dependencies: this test uses temp suite agent files, temp suite state, and runtime composition fake through ExtensionAPI.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeSuiteAgent(agentDir, {
				id: "suite-builder",
				description: "Builds code",
				body: "Suite builder prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("suite-builder", ctx);

			expect(await readOnlySuiteStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "suite-builder",
			});
			await expect(
				readdir(join(agentDir, "agent-selection", "state")),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect(ctx.notifications).toEqual([]);

			const result = await getBeforeAgentStartHandler(pi)(
				{
					type: "before_agent_start",
					systemPrompt: "Base prompt",
				},
				ctx,
			);
			expect(result).toEqual({
				systemPrompt: "Base prompt\n\nSuite builder prompt",
			});
		});
	});

	test("uses only suite agents when the suite agents directory exists", async () => {
		// Purpose: suite agents must not be merged with legacy agents once the suite agents directory exists.
		// Input and expected output: legacy-only agent is not selectable, and duplicate IDs use the suite prompt.
		// Edge case: both suite and legacy directories exist with overlapping IDs.
		// Dependencies: this test uses isolated suite and legacy agent files plus the runtime prompt composition handler.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeSuiteAgent(agentDir, {
				id: "builder",
				description: "Suite builder",
				body: "Suite prompt",
			});
			await writeAgent(agentDir, {
				id: "builder",
				description: "Legacy builder",
				body: "Legacy prompt",
			});
			await writeAgent(agentDir, {
				id: "legacy-only",
				description: "Legacy only",
				body: "Legacy only prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("legacy-only", ctx);
			expect(ctx.notifications).toContainEqual({
				message: "[main-agent-selection] agent legacy-only was not found",
				type: "warning",
			});

			await getCommand(pi, "agent").handler("builder", ctx);
			const result = await getBeforeAgentStartHandler(pi)(
				{
					type: "before_agent_start",
					systemPrompt: "Base prompt",
				},
				ctx,
			);
			expect(result).toEqual({
				systemPrompt: "Base prompt\n\nSuite prompt",
			});
		});
	});

	test("selects an exact project agent beside a case-variant global agent", async () => {
		// Purpose: main-agent selection must resolve project-local definitions against the command cwd without folding distinct names.
		// Input and expected output: exact local builder contributes its prompt while global Builder remains a separate choice.
		// Edge case: the command must use the selected agent's exact case.
		// Dependencies: this test uses isolated suite and project agent files plus runtime composition fakes.
		await withIsolatedAgentDir(async (agentDir) => {
			const projectDir = join(agentDir, "project");
			await mkdir(projectDir);
			await writeSuiteAgent(agentDir, {
				id: "Builder",
				description: "Global builder",
				body: "Global builder prompt",
			});
			await writeProjectAgent(projectDir, {
				id: "builder",
				description: "Project builder",
				body: "Project builder prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(projectDir);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("builder", ctx);
			const result = await getBeforeAgentStartHandler(pi)(
				{ type: "before_agent_start", systemPrompt: "Base prompt" },
				ctx,
			);

			expect(ctx.notifications).toEqual([]);
			expect(await readOnlySuiteStateFile(agentDir)).toEqual({
				cwd: projectDir,
				activeAgentId: "builder",
			});
			expect(result).toEqual({
				systemPrompt: "Base prompt\n\nProject builder prompt",
			});
		});
	});

	test("registers /agent command and Ctrl+Alt+A shortcut", async () => {
		// Purpose: the extension must expose both selection entry points.
		// Input and expected output: loading the factory registers /agent and Ctrl+Alt+A.
		// Edge case: registration happens before any session or agent files exist.
		// Dependencies: this test uses only an in-memory ExtensionAPI fake.
		const pi = createExtensionApiFake();

		mainAgentSelection(pi);

		expect(getCommand(pi, "agent")).toMatchObject({ name: "agent" });
		expect(getShortcut(pi, "ctrl+alt+a")).toMatchObject({
			shortcut: "ctrl+alt+a",
		});
	});

	test("selects an agent through /agent, persists state, applies model and thinking, and publishes runtime contribution", async () => {
		// Purpose: explicit /agent selection must apply only selected main-agent behavior and persist minimal state.
		// Input and expected output: /agent builder selects Builder, writes the stored activeAgentId, and applies the model with max reasoning, tools, and prompt contribution.
		// Edge case: the highest supported reasoning level must load while state preserves agent ID casing and omits model, thinking level, and tools.
		// Dependencies: this test uses temp agent files, temp state, fake model calls, and runtime composition fake through ExtensionAPI.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai", "gpt-test");
			await writeAgent(agentDir, {
				id: "Builder",
				description: "Builds code",
				body: "Builder system prompt",
				model: { id: "openai/gpt-test", thinking: "max" },
				tools: ["read", "write"],
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("Builder", ctx);

			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "Builder",
			});
			expect(pi.setModelCalls).toEqual([model]);
			expect(pi.thinkingCalls).toEqual(["max"]);
			expect(pi.activeToolCalls).toEqual([["read", "write"]]);
			expect(ctx.statusCalls).toEqual([]);
			expect(ctx.notifications).toEqual([]);

			const result = await getBeforeAgentStartHandler(pi)(
				{
					type: "before_agent_start",
					systemPrompt: "Base prompt",
				},
				ctx,
			);
			expect(result).toEqual({
				systemPrompt: "Base prompt\n\nBuilder system prompt",
			});
		});
	});

	test("publishes canonical workflow policy for selected main agent", async () => {
		// Purpose: main runtime metadata must carry canonical workflow IDs resolved before other agent side effects.
		// Input and expected output: exact Review selection publishes the catalog spelling while applying the agent normally.
		// Edge case: workflow policy remains independent from the selected tool list.
		// Dependencies: this test uses the shared per-Pi workflow catalog publication and isolated agent state.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Reviewer",
				description: "Reviews",
				body: "Reviewer prompt",
				tools: ["read"],
				workflows: ["Review"],
			});
			const pi = createExtensionApiFake();
			publishWorkflowCatalogPolicy({ ids: ["Review", "Delivery"] });
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("Reviewer", ctx);

			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.workflows,
			).toEqual(["Review"]);
			expect(pi.activeToolCalls).toEqual([["read"]]);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "Reviewer",
			});
		});
	});

	test("rejects unknown main-agent workflow before application side effects", async () => {
		// Purpose: an unknown explicit workflow must reject main-agent activation atomically.
		// Input and expected output: Missing fails without replacing an active agent's model, thinking, tools, contribution, or persisted state.
		// Edge case: a valid model and tool policy prove workflow validation owns the first failure while prior state remains authoritative.
		// Dependencies: this test uses isolated agent files and the shared catalog publication.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai", "gpt-test");
			await writeAgent(agentDir, {
				id: "Stable",
				description: "Stable policy",
				body: "Stable prompt",
				tools: ["read"],
				workflows: ["Review"],
			});
			await writeAgent(agentDir, {
				id: "Broken",
				description: "Broken policy",
				body: "Broken prompt",
				model: { id: "openai/gpt-test", thinking: "high" },
				tools: ["read"],
				workflows: ["Missing"],
			});
			const pi = createExtensionApiFake();
			publishWorkflowCatalogPolicy({ ids: ["Review"] });
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("Stable", ctx);
			const contributionBeforeRejection =
				getAgentRuntimeComposition(pi).getSelectedAgentContribution();
			const activeToolCallsBeforeRejection = [...pi.activeToolCalls];

			await getCommand(pi, "agent").handler("Broken", ctx);

			expect(pi.setModelCalls).toEqual([]);
			expect(pi.thinkingCalls).toEqual([]);
			expect(pi.activeToolCalls).toEqual(activeToolCallsBeforeRejection);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBe(contributionBeforeRejection);
			expect(ctx.notifications[0]?.message).toContain("Missing");
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "Stable",
			});
		});
	});

	test("rejects invalid workflow policy during persisted restore atomically", async () => {
		// Purpose: reload must not partially replace an active selection when its persisted agent policy becomes invalid.
		// Input and expected output: Stable is active, its workflow becomes unknown, and reload preserves every prior runtime value and exact state bytes.
		// Edge case: diagnostics distinguish a rejected application attempt from an applied restore.
		// Dependencies: isolated agent files, persisted state, runtime composition, and runtime diagnostics.
		await withIsolatedAgentDir(async (agentDir) => {
			await enableRuntimeDiagnostics(agentDir);
			const model = createModel("openai", "gpt-test");
			const stableAgent = {
				id: "Stable",
				description: "Stable policy",
				body: "Stable prompt",
				model: { id: "openai/gpt-test", thinking: "high" as const },
				tools: ["read"],
				workflows: ["Review"],
			};
			await writeAgent(agentDir, stableAgent);
			const pi = createExtensionApiFake({
				activeTools: ["read", "bash"],
				allTools: ["read", "bash", "write"],
			});
			publishWorkflowCatalogPolicy({ ids: ["Review"] });
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("Stable", ctx);

			const contribution =
				getAgentRuntimeComposition(pi).getSelectedAgentContribution();
			const modelCalls = [...pi.setModelCalls];
			const thinkingCalls = [...pi.thinkingCalls];
			const activeToolCalls = pi.activeToolCalls.map((names) => [...names]);
			const stateBytes = await readSelectedStateBytes(agentDir, "/tmp/project");
			const diagnosticOffset = (await readRuntimeDiagnosticEvents(agentDir))
				.length;
			await writeAgent(agentDir, {
				...stableAgent,
				workflows: ["Missing"],
			});

			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "reload" },
				ctx,
			);

			expect(pi.setModelCalls).toEqual(modelCalls);
			expect(pi.thinkingCalls).toEqual(thinkingCalls);
			expect(pi.activeToolCalls).toEqual(activeToolCalls);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBe(contribution);
			expect(await readSelectedStateBytes(agentDir, "/tmp/project")).toEqual(
				stateBytes,
			);
			const lifecycleEvents = (
				await readRuntimeDiagnosticEvents(agentDir)
			).slice(diagnosticOffset);
			expect(lifecycleEvents).not.toContain(
				"main-agent-selection.apply.resolved",
			);
			expect(lifecycleEvents).not.toContain(
				"main-agent-selection.restore.applied",
			);
			expect(ctx.notifications.at(-1)?.message).toContain("Missing");
		});
	});

	// A Suite child without a worker ID neither restores a main agent nor captures a replacement handoff.
	test("skips restoration and replacement handoff in a marked child", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange
			const model = createModel("selection-test", "selected");
			await writeSuiteAgent(agentDir, {
				id: "selected",
				description: "Saved main agent",
				body: "Saved main agent",
				model: { id: "selection-test/selected" },
			});
			await writeSuiteSelectedAgentState(agentDir, agentDir, {
				cwd: agentDir,
				activeAgentId: "selected",
			});
			const child = createExtensionApiFake();
			const main = createExtensionApiFake();
			const ctx = createCommandContext(agentDir, undefined, [model]);

			// Act
			process.env[CHILD_AGENT_PROCESS_ENV] = "1";
			mainAgentSelection(child);
			await getHandler(child, "session_start")({ reason: "startup" }, ctx);
			getAgentRuntimeComposition(child).clearSelectedAgentContribution();
			await getHandler(child, "session_shutdown")({ reason: "resume" }, ctx);
			delete process.env[CHILD_AGENT_PROCESS_ENV];
			mainAgentSelection(main);
			await getHandler(main, "session_start")({ reason: "resume" }, ctx);

			// Assert
			expect(child.setModelCalls).toEqual([]);
			expect(main.setModelCalls).toEqual([model]);
		});
	});

	test("rejects invalid workflow policy during session replacement handoff atomically", async () => {
		// Purpose: replacement handoff must not partially replace runtime state when the handed-off agent policy becomes invalid.
		// Input and expected output: Guard is active in the replacement runtime, rejected Stable leaves Guard and exact persisted bytes unchanged.
		// Edge case: the handoff is consumed while application diagnostics still record no successful resolution.
		// Dependencies: fresh extension instances, process-wide handoff storage, isolated state, and runtime diagnostics.
		await withIsolatedAgentDir(async (agentDir) => {
			await enableRuntimeDiagnostics(agentDir);
			const model = createModel("openai", "gpt-test");
			const stableAgent = {
				id: "Stable",
				description: "Stable policy",
				body: "Stable prompt",
				model: { id: "openai/gpt-test", thinking: "high" as const },
				tools: ["read"],
				workflows: ["Review"],
			};
			await writeAgent(agentDir, stableAgent);
			await writeAgent(agentDir, {
				id: "Guard",
				description: "Replacement guard",
				body: "Guard prompt",
				model: { id: "openai/gpt-test", thinking: "low" },
				tools: ["write"],
				workflows: ["Review"],
			});
			const oldPi = createExtensionApiFake({
				activeTools: ["read", "bash"],
				allTools: ["read", "bash", "write"],
			});
			publishWorkflowCatalogPolicy({ ids: ["Review"] });
			const oldCtx = createCommandContext("/tmp/project", undefined, [model]);
			const oldFactory = await importFreshMainAgentSelection();
			oldFactory(oldPi);
			await getCommand(oldPi, "agent").handler("Stable", oldCtx);
			await getHandler(oldPi, "session_shutdown")(
				{ type: "session_shutdown", reason: "new" },
				oldCtx,
			);
			await writeAgent(agentDir, {
				...stableAgent,
				workflows: ["Missing"],
			});

			const newPi = createExtensionApiFake({
				activeTools: ["read", "bash"],
				allTools: ["read", "bash", "write"],
			});
			publishWorkflowCatalogPolicy({ ids: ["Review"] });
			const newCtx = createCommandContext("/tmp/project", undefined, [model]);
			const newFactory = await importFreshMainAgentSelection();
			newFactory(newPi);
			await getCommand(newPi, "agent").handler("Guard", newCtx);
			const contribution =
				getAgentRuntimeComposition(newPi).getSelectedAgentContribution();
			const modelCalls = [...newPi.setModelCalls];
			const thinkingCalls = [...newPi.thinkingCalls];
			const activeToolCalls = newPi.activeToolCalls.map((names) => [...names]);
			const stateBytes = await readSelectedStateBytes(agentDir, "/tmp/project");
			const diagnosticOffset = (await readRuntimeDiagnosticEvents(agentDir))
				.length;

			await getHandler(newPi, "session_start")(
				{ type: "session_start", reason: "new" },
				newCtx,
			);

			expect(newPi.setModelCalls).toEqual(modelCalls);
			expect(newPi.thinkingCalls).toEqual(thinkingCalls);
			expect(newPi.activeToolCalls).toEqual(activeToolCalls);
			expect(
				getAgentRuntimeComposition(newPi).getSelectedAgentContribution(),
			).toBe(contribution);
			expect(await readSelectedStateBytes(agentDir, "/tmp/project")).toEqual(
				stateBytes,
			);
			const lifecycleEvents = (
				await readRuntimeDiagnosticEvents(agentDir)
			).slice(diagnosticOffset);
			expect(lifecycleEvents).not.toContain(
				"main-agent-selection.apply.resolved",
			);
			expect(lifecycleEvents).not.toContain(
				"main-agent-selection.restore.applied",
			);
			expect(lifecycleEvents).not.toContain(
				"main-agent-selection.session-start.handoff-restored",
			);
			expect(newCtx.notifications.at(-1)?.message).toContain("Missing");
		});
	});

	test("does not apply external selected-agent state changes before reload when the session started without an agent", async () => {
		// Purpose: running sessions must not reread selected-agent state before each prompt.
		// Input and expected output: missing state at startup keeps selectedAgentContribution undefined after an external Sage state file appears.
		// Edge case: the external state is valid for the current working directory.
		// Dependencies: this test uses the session_start and before_agent_start handlers from the shared runtime composition.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}

			await sessionStart({ type: "session_start", reason: "startup" }, ctx);
			await mkdir(join(agentDir, "agent-selection", "state"), {
				recursive: true,
			});
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});

			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBeUndefined();
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBeUndefined();
		});
	});

	test("reload rereads selected-agent state and updates runtime contribution", async () => {
		// Purpose: /reload must be the boundary where persisted selected-agent state affects the running session.
		// Input and expected output: missing state at startup then exact Sage state before reload publishes Sage prompt after reload.
		// Edge case: reload preserves the stored agent ID spelling in runtime contribution.
		// Dependencies: this test writes only isolated agent definitions and selected-agent state files.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}

			await sessionStart({ type: "session_start", reason: "startup" }, ctx);
			await mkdir(join(agentDir, "agent-selection", "state"), {
				recursive: true,
			});
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});

			await sessionStart({ type: "session_start", reason: "reload" }, ctx);

			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("Sage");
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toEqual({ systemPrompt: "Base prompt\n\nSage prompt" });
		});
	});

	test("resume preserves current main agent across fresh extension instances", async () => {
		// Purpose: /resume must keep the active main agent across the replacement runtime.
		// Input and expected output: old runtime has Coder active, target cwd state names Sage, and resumed runtime keeps Coder active.
		// Edge case: the resumed session uses a different cwd, so the handoff cannot be keyed only by cwd.
		// Dependencies: this test uses isolated agent files, selected-agent state, fake model calls, fake session files, and fake runtime composition per ExtensionAPI instance.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai", "gpt-test");
			await writeAgent(agentDir, {
				id: "Coder",
				description: "Writes code",
				body: "Coder prompt",
				model: { id: "openai/gpt-test", thinking: "high" },
				tools: ["read", "write"],
			});
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const oldPi = createExtensionApiFake({
				activeTools: ["read", "bash", "write"],
				allTools: ["read", "bash", "edit", "write"],
			});
			const oldCtx = createCommandContext(
				"/tmp/source-project",
				undefined,
				[model],
				undefined,
				[],
				createKeybindingsFake(),
				"/tmp/source-session.json",
			);
			const oldMainAgentSelection = await importFreshMainAgentSelection();
			oldMainAgentSelection(oldPi);

			await getCommand(oldPi, "agent").handler("Coder", oldCtx);
			await writeSuiteSelectedAgentState(agentDir, "/tmp/target-project", {
				cwd: "/tmp/target-project",
				activeAgentId: "Sage",
			});
			await getHandler(oldPi, "session_shutdown")(
				{
					type: "session_shutdown",
					reason: "resume",
					targetSessionFile: "/tmp/target-session.json",
				},
				oldCtx,
			);

			const resumedPi = createExtensionApiFake({
				activeTools: ["read", "bash", "write"],
				allTools: ["read", "bash", "edit", "write"],
			});
			const resumedCtx = createCommandContext(
				"/tmp/target-project",
				undefined,
				[model],
				undefined,
				[],
				createKeybindingsFake(),
				"/tmp/target-session.json",
			);
			const resumedMainAgentSelection = await importFreshMainAgentSelection();
			resumedMainAgentSelection(resumedPi);

			await getHandler(resumedPi, "session_start")(
				{
					type: "session_start",
					reason: "resume",
					previousSessionFile: "/tmp/source-session.json",
				},
				resumedCtx,
			);

			expect(resumedPi.setModelCalls).toEqual([model]);
			expect(resumedPi.thinkingCalls).toEqual(["high"]);
			expect(resumedPi.activeToolCalls).toEqual([["read", "write"]]);
			expect(
				getAgentRuntimeComposition(resumedPi).getSelectedAgentContribution()
					?.agent?.id,
			).toBe("Coder");
			expect(
				await getBeforeAgentStartHandler(resumedPi)(
					{ systemPrompt: "Base prompt" },
					resumedCtx,
				),
			).toEqual({ systemPrompt: "Base prompt\n\nCoder prompt" });
		});
	});

	test("new session keeps current main-agent runtime contribution", async () => {
		// Purpose: /new must start a fresh chat without changing the active main agent.
		// Input and expected output: Coder is active, persisted state changes to Sage, and session_start reason new keeps Coder prompt active.
		// Edge case: the external state is valid and would switch the agent if /new reread selected-agent state.
		// Dependencies: this test uses only isolated agent files, selected-agent state, and in-memory session handlers.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Coder",
				description: "Writes code",
				body: "Coder prompt",
			});
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			const sessionStart = getHandler(pi, "session_start");

			await getCommand(pi, "agent").handler("Coder", ctx);
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});

			await sessionStart({ type: "session_start", reason: "new" }, ctx);

			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("Coder");
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toEqual({ systemPrompt: "Base prompt\n\nCoder prompt" });
		});
	});

	test("new session preserves current main agent across fresh extension instances", async () => {
		// Purpose: real /new replaces the extension runtime, so the selected main agent must cross that boundary.
		// Input and expected output: old Coder selection plus a later Sage state file still starts the new runtime with Coder prompt, tools, model, and thinking.
		// Edge case: each extension instance is imported separately to match pi's moduleCache false extension loader.
		// Dependencies: this test uses isolated agent files, selected-agent state, fake model calls, and fake runtime composition per ExtensionAPI instance.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai", "gpt-test");
			await writeAgent(agentDir, {
				id: "Coder",
				description: "Writes code",
				body: "Coder prompt",
				model: { id: "openai/gpt-test", thinking: "high" },
				tools: ["read", "write"],
			});
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const oldPi = createExtensionApiFake({
				activeTools: ["read", "bash", "write"],
				allTools: ["read", "bash", "edit", "write"],
			});
			const oldCtx = createCommandContext("/tmp/project", undefined, [model]);
			const oldMainAgentSelection = await importFreshMainAgentSelection();
			oldMainAgentSelection(oldPi);

			await getCommand(oldPi, "agent").handler("Coder", oldCtx);
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});
			await getHandler(oldPi, "session_shutdown")(
				{ type: "session_shutdown", reason: "new" },
				oldCtx,
			);

			const newPi = createExtensionApiFake({
				activeTools: ["read", "bash", "write"],
				allTools: ["read", "bash", "edit", "write"],
			});
			const newCtx = createCommandContext("/tmp/project", undefined, [model]);
			const newMainAgentSelection = await importFreshMainAgentSelection();
			newMainAgentSelection(newPi);

			await getHandler(newPi, "session_start")(
				{ type: "session_start", reason: "new" },
				newCtx,
			);

			expect(newPi.setModelCalls).toEqual([model]);
			expect(newPi.thinkingCalls).toEqual(["high"]);
			expect(newPi.activeToolCalls).toEqual([["read", "write"]]);
			expect(
				getAgentRuntimeComposition(newPi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("Coder");
			expect(
				await getBeforeAgentStartHandler(newPi)(
					{ systemPrompt: "Base prompt" },
					newCtx,
				),
			).toEqual({ systemPrompt: "Base prompt\n\nCoder prompt" });
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});
		});
	});

	test("new session handoff is consumed once", async () => {
		// Purpose: a /new handoff must not restore a stale agent after the first replacement runtime consumes it.
		// Input and expected output: Coder is restored once, then a second fresh new-session runtime without a preceding shutdown has no contribution.
		// Edge case: persisted state names Sage, but reason new must not reread disk after the handoff is gone.
		// Dependencies: this test uses fresh extension imports to simulate replacement runtimes.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Coder",
				description: "Writes code",
				body: "Coder prompt",
			});
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const oldPi = createExtensionApiFake();
			const oldCtx = createCommandContext("/tmp/project");
			const oldMainAgentSelection = await importFreshMainAgentSelection();
			oldMainAgentSelection(oldPi);

			await getCommand(oldPi, "agent").handler("Coder", oldCtx);
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});
			await getHandler(oldPi, "session_shutdown")(
				{ type: "session_shutdown", reason: "new" },
				oldCtx,
			);

			const firstNewPi = createExtensionApiFake();
			const firstNewCtx = createCommandContext("/tmp/project");
			const firstNewMainAgentSelection = await importFreshMainAgentSelection();
			firstNewMainAgentSelection(firstNewPi);
			await getHandler(firstNewPi, "session_start")(
				{ type: "session_start", reason: "new" },
				firstNewCtx,
			);

			const secondNewPi = createExtensionApiFake();
			const secondNewCtx = createCommandContext("/tmp/project");
			const secondNewMainAgentSelection = await importFreshMainAgentSelection();
			secondNewMainAgentSelection(secondNewPi);
			await getHandler(secondNewPi, "session_start")(
				{ type: "session_start", reason: "new" },
				secondNewCtx,
			);

			expect(
				getAgentRuntimeComposition(firstNewPi).getSelectedAgentContribution()
					?.agent?.id,
			).toBe("Coder");
			expect(
				getAgentRuntimeComposition(secondNewPi).getSelectedAgentContribution(),
			).toBeUndefined();
			expect(
				await getBeforeAgentStartHandler(secondNewPi)(
					{ systemPrompt: "Base prompt" },
					secondNewCtx,
				),
			).toBeUndefined();
		});
	});

	test("fork lifecycle preserves current main agent for /fork and /clone", async () => {
		// Purpose: /fork and /clone must keep the active main agent across the replacement runtime.
		// Input and expected output: old runtime has Coder active, persisted state changes to Sage, and the forked runtime keeps Coder active.
		// Edge case: pi exposes both /fork and /clone to extensions as session_start reason fork, so state must not be reread for that reason.
		// Dependencies: this test uses fresh extension imports to simulate pi's replacement runtime after a fork lifecycle.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Coder",
				description: "Writes code",
				body: "Coder prompt",
			});
			await writeAgent(agentDir, {
				id: "Sage",
				description: "Guides work",
				body: "Sage prompt",
			});
			const oldPi = createExtensionApiFake();
			const oldCtx = createCommandContext("/tmp/project");
			const oldMainAgentSelection = await importFreshMainAgentSelection();
			oldMainAgentSelection(oldPi);

			await getCommand(oldPi, "agent").handler("Coder", oldCtx);
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});
			await getHandler(oldPi, "session_shutdown")(
				{ type: "session_shutdown", reason: "fork" },
				oldCtx,
			);

			const forkedPi = createExtensionApiFake();
			const forkedCtx = createCommandContext("/tmp/project");
			const forkedMainAgentSelection = await importFreshMainAgentSelection();
			forkedMainAgentSelection(forkedPi);

			await getHandler(forkedPi, "session_start")(
				{ type: "session_start", reason: "fork" },
				forkedCtx,
			);

			expect(
				getAgentRuntimeComposition(forkedPi).getSelectedAgentContribution()
					?.agent?.id,
			).toBe("Coder");
			expect(
				await getBeforeAgentStartHandler(forkedPi)(
					{ systemPrompt: "Base prompt" },
					forkedCtx,
				),
			).toEqual({ systemPrompt: "Base prompt\n\nCoder prompt" });
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "Sage",
			});
		});
	});

	test("reload rereads no-agent state and clears current main-agent runtime contribution", async () => {
		// Purpose: /reload must still apply a persisted No agent state.
		// Input and expected output: Coder is active, persisted state changes to null, and reload clears the prompt contribution.
		// Edge case: the active runtime contribution exists before reload.
		// Dependencies: this test uses only isolated agent files, selected-agent state, and in-memory session handlers.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Coder",
				description: "Writes code",
				body: "Coder prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}

			await getCommand(pi, "agent").handler("Coder", ctx);
			await writeSuiteSelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: null,
			});

			await sessionStart({ type: "session_start", reason: "reload" }, ctx);

			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBeUndefined();
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();
		});
	});

	test("applies selected agent without status updates when UI is unavailable", async () => {
		// Purpose: non-interactive pi modes must not receive selected-agent status UI calls.
		// Input and expected output: explicit /agent selection with hasUI false applies tools and writes state, but records no status calls.
		// Edge case: the UI object still has setStatus, but hasUI is the authoritative mode signal.
		// Dependencies: this test uses temp agent files, temp state, fake tools, and runtime composition fake through ExtensionAPI.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
				tools: ["read"],
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project", undefined, [], false);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("builder", ctx);

			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "builder",
			});
			expect(pi.activeToolCalls).toEqual([["read"]]);
			expect(ctx.statusCalls).toEqual([]);
			expect(ctx.notifications).toEqual([]);
		});
	});

	test("resolves main-agent wildcard tool policy before applying active tools", async () => {
		// Purpose: main-agent tools must use the same exact-name and wildcard policy as child subagent tools.
		// Input and expected output: /agent coder resolves team_* and asteria_* against the registered tool list before setActiveTools().
		// Edge case: wildcard expansion preserves configured order and expands only matching registered tools.
		// Dependencies: this test uses temp agent files, fake tool registry, and runtime composition fake through ExtensionAPI.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Codes",
				body: "Coder system prompt",
				tools: [
					"consult_advisor",
					"subagent_start",
					"read",
					"team_*",
					"asteria_*",
				],
			});
			const pi = createExtensionApiFake({
				allTools: [
					"consult_advisor",
					"subagent_start",
					"read",
					"bash",
					"team_topic_list",
					"team_message_get",
					"asteria_find_symbol",
					"asteria_find_referencing_symbols",
				],
			});
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("coder", ctx);

			expect(pi.activeToolCalls).toEqual([
				[
					"consult_advisor",
					"subagent_start",
					"read",
					"team_topic_list",
					"team_message_get",
					"asteria_find_symbol",
					"asteria_find_referencing_symbols",
				],
			]);
			expect(ctx.notifications).toEqual([]);
		});
	});

	test("rejects invalid main-agent tool policy without persisting stale selection", async () => {
		// Purpose: invalid main-agent tool policy must fail closed instead of applying partial tools or persisting a broken agent.
		// Input and expected output: /agent coder with missing team_* match reports an issue, clears selection state, and does not call setActiveTools().
		// Edge case: wildcard validation fails before active-tool mutation.
		// Dependencies: this test uses temp agent files, fake tool registry, and temp selected-agent state.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Codes",
				body: "Coder system prompt",
				tools: ["read", "mcp__*", "team_*"],
			});
			const pi = createExtensionApiFake({ allTools: ["read", "bash"] });
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("coder", ctx);

			expect(pi.activeToolCalls).toEqual([]);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: null,
			});
			expect(ctx.notifications).toEqual([
				{
					message: `[main-agent-selection] agent coder (${join(agentDir, "agents", "coder.md")}): tool pattern team_* did not match any available tool`,
					type: "warning",
				},
			]);
		});
	});

	test("clears selection through /agent none and the No agent selector option", async () => {
		// Purpose: the explicit no-agent state must remove the active main-agent prompt and tool policy.
		// Input and expected output: selecting builder then /agent none stores activeAgentId null, restores baseline tools, and publishes no prompt.
		// Edge case: the interactive selector must also expose the No agent option and clear the same state.
		// Dependencies: this test uses temp agent files, temp state, fake model calls, and runtime composition fake through ExtensionAPI.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
				tools: ["write"],
			});
			const pi = createExtensionApiFake({ activeTools: ["read", "write"] });
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("builder", ctx);
			await getCommand(pi, "agent").handler("none", ctx);

			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: null,
			});
			expect(pi.activeToolCalls).toEqual([["write"], ["read", "write"]]);
			expect(ctx.statusCalls).toEqual([]);
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();

			const selectorCtx = createCommandContext("/tmp/project", "__none__");
			await getShortcut(pi, "ctrl+alt+a").handler(selectorCtx);

			expect(selectorCtx.customCalls[0]?.renderedLines).toContain("→ No agent");
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: null,
			});
		});
	});

	test("restores the current agent when opening the /agent selector", async () => {
		// Purpose: opening /agent without arguments must highlight the current directory selection.
		// Input and expected output: persisted reviewer state renders reviewer as the selected row.
		// Edge case: No agent remains present but is not selected when an agent is active.
		// Dependencies: this test uses temp agent files, temp state, and an in-memory custom UI component.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
			});
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("reviewer", selectionCtx);

			const dialogCtx = createCommandContext("/tmp/project");
			await getCommand(pi, "agent").handler("", dialogCtx);

			const renderedLines = dialogCtx.customCalls[0]?.renderedLines ?? [];
			expect(renderedLines).toContain("  No agent");
			expect(renderedLines).toContain("  builder — Builds code");
			expect(renderedLines).toContain("→ reviewer — Reviews code");
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "reviewer",
			});
		});
	});

	test("filters the /agent selector by typed substring", async () => {
		// Purpose: typing in the /agent selector must immediately narrow visible agent options.
		// Input and expected output: entering "view" shows reviewer because the visible row contains "Reviews" and hides builder.
		// Edge case: matching uses a substring that is not at the start of the agent ID.
		// Dependencies: this test uses temp agent files and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
			});
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["view"],
			);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("", ctx);

			const renderedAfterSearch = ctx.customCalls.at(-1)?.renderedLines ?? [];
			expect(renderedAfterSearch).toContain("→ reviewer — Reviews code");
			expect(renderedAfterSearch).not.toContain("  builder — Builds code");
		});
	});

	test("filters the /agent selector case-insensitively and reports empty matches", async () => {
		// Purpose: selector search must be case-insensitive and show an empty-result state when no agent row matches.
		// Input and expected output: entering "REVIEW" shows reviewer, then replacing it with "missing" shows no matches.
		// Edge case: uppercase input must match lowercase visible text, and unmatched input must not leave stale rows visible.
		// Dependencies: this test uses temp agent files and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
			});
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["REVIEW", "\u0015", "missing"],
			);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("", ctx);

			expect(ctx.customCalls[1]?.renderedLines).toContain(
				"→ reviewer — Reviews code",
			);
			const renderedAfterMissing = ctx.customCalls.at(-1)?.renderedLines ?? [];
			expect(renderedAfterMissing).toContain("  No matching agents");
			expect(renderedAfterMissing).not.toContain("  builder — Builds code");
			expect(renderedAfterMissing).not.toContain("→ reviewer — Reviews code");
		});
	});

	test("keeps the current agent highlighted when filtering leaves it available", async () => {
		// Purpose: filtering must not reset the highlighted row away from the current agent when it still matches.
		// Input and expected output: reviewer is active, "project" matches builder and reviewer, and reviewer stays highlighted.
		// Edge case: the active agent remains second in the filtered list rather than becoming the first visible match.
		// Dependencies: this test uses temp agent files, temp selected-agent state, and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds project",
				body: "Builder system prompt",
			});
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews project",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("reviewer", selectionCtx);

			const dialogCtx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["project"],
			);
			await getCommand(pi, "agent").handler("", dialogCtx);

			const renderedAfterSearch =
				dialogCtx.customCalls.at(-1)?.renderedLines ?? [];
			expect(renderedAfterSearch).toContain("  builder — Builds project");
			expect(renderedAfterSearch).toContain("→ reviewer — Reviews project");
			expect(renderedAfterSearch).not.toContain("→ builder — Builds project");
		});
	});

	test("keeps the filtered candidate active after clearing the /agent selector search", async () => {
		// Purpose: clearing the search must preserve the local menu candidate chosen while the previous active agent was hidden.
		// Input and expected output: coder is active, "team" leaves only Team Lead visible, clearing the query keeps Team Lead highlighted and Enter applies it.
		// Edge case: the previously active agent becomes visible again after clearing the filter but must not steal the local menu selection.
		// Dependencies: this test uses temp agent files, temp selected-agent state, and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Writes code",
				body: "Coder system prompt",
			});
			await writeAgent(agentDir, {
				id: "team-lead",
				description: "Team Lead",
				body: "Team lead system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("coder", selectionCtx);

			const dialogCtx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["team", "\u0015", "\n"],
			);
			await getCommand(pi, "agent").handler("", dialogCtx);

			expect(dialogCtx.customCalls[1]?.renderedLines).toContain(
				"→ team-lead — Team Lead",
			);
			expect(dialogCtx.customCalls[2]?.renderedLines).toContain(
				"→ team-lead — Team Lead",
			);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "team-lead",
			});
		});
	});

	test("keeps the persisted /agent selection unchanged when cancelling after filtering", async () => {
		// Purpose: Escape must close the filtered selector without applying the local menu candidate.
		// Input and expected output: coder is active, "team" highlights Team Lead, Escape keeps coder persisted.
		// Edge case: the local candidate differs from the persisted active agent when cancellation happens.
		// Dependencies: this test uses temp agent files, temp selected-agent state, and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Writes code",
				body: "Coder system prompt",
			});
			await writeAgent(agentDir, {
				id: "team-lead",
				description: "Team Lead",
				body: "Team lead system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("coder", selectionCtx);

			const dialogCtx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["team", "\u001b"],
			);
			await getCommand(pi, "agent").handler("", dialogCtx);

			expect(dialogCtx.customCalls[1]?.renderedLines).toContain(
				"→ team-lead — Team Lead",
			);
			expect(dialogCtx.customCompletions).toEqual([undefined]);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "coder",
			});
		});
	});

	test("filters the /agent selector by agent ID text", async () => {
		// Purpose: search must match the ID part of the visible `id — description` row.
		// Input and expected output: entering "alpha" shows alpha-coder even though the description does not contain "alpha".
		// Edge case: ID-only matches must not depend on the description text.
		// Dependencies: this test uses temp agent files and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "alpha-coder",
				description: "Writes code",
				body: "Alpha coder system prompt",
			});
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["alpha"],
			);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("", ctx);

			const renderedAfterSearch = ctx.customCalls.at(-1)?.renderedLines ?? [];
			expect(renderedAfterSearch).toContain("→ alpha-coder — Writes code");
			expect(renderedAfterSearch).not.toContain("  reviewer — Reviews code");
		});
	});

	test("keeps a navigated filtered candidate active after clearing the /agent selector search", async () => {
		// Purpose: navigation inside a filtered multi-match list must update the local menu candidate.
		// Input and expected output: injected Down moves from alpha to beta, clearing search keeps beta highlighted, and Enter applies beta.
		// Edge case: the navigated candidate differs from the first filtered result and from the persisted active agent.
		// Dependencies: this test uses temp agent files, temp selected-agent state, injected keybindings, and custom UI input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Writes code",
				body: "Coder system prompt",
			});
			await writeAgent(agentDir, {
				id: "alpha-team",
				description: "Alpha group",
				body: "Alpha team system prompt",
			});
			await writeAgent(agentDir, {
				id: "beta-team",
				description: "Beta group",
				body: "Beta team system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("coder", selectionCtx);

			const dialogCtx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["team", "next", "\u0015", "choose"],
				createKeybindingsFake({
					next: "tui.select.down",
					choose: "tui.select.confirm",
				}),
			);
			await getCommand(pi, "agent").handler("", dialogCtx);

			expect(dialogCtx.customCalls[1]?.renderedLines).toContain(
				"→ alpha-team — Alpha group",
			);
			expect(dialogCtx.customCalls[2]?.renderedLines).toContain(
				"→ beta-team — Beta group",
			);
			expect(dialogCtx.customCalls[3]?.renderedLines).toContain(
				"→ beta-team — Beta group",
			);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "beta-team",
			});
		});
	});

	test("keeps filtered navigation local when cancelling the /agent selector", async () => {
		// Purpose: filtered arrow navigation must not persist selection before Enter.
		// Input and expected output: Down highlights beta-team, Escape closes the selector, and coder remains persisted.
		// Edge case: the local candidate changed through navigation rather than automatic first-match selection.
		// Dependencies: this test uses temp agent files, temp selected-agent state, injected keybindings, and custom UI input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Writes code",
				body: "Coder system prompt",
			});
			await writeAgent(agentDir, {
				id: "alpha-team",
				description: "Alpha group",
				body: "Alpha team system prompt",
			});
			await writeAgent(agentDir, {
				id: "beta-team",
				description: "Beta group",
				body: "Beta team system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("coder", selectionCtx);

			const dialogCtx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["team", "next", "cancel"],
				createKeybindingsFake({
					next: "tui.select.down",
					cancel: "tui.select.cancel",
				}),
			);
			await getCommand(pi, "agent").handler("", dialogCtx);

			expect(dialogCtx.customCalls[2]?.renderedLines).toContain(
				"→ beta-team — Beta group",
			);
			expect(dialogCtx.customCompletions).toEqual([undefined]);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "coder",
			});
		});
	});

	test("keeps the persisted /agent selection unchanged when confirming an empty filter result", async () => {
		// Purpose: Enter on an empty filtered list must not apply a stale local menu candidate.
		// Input and expected output: coder remains persisted after entering a missing query and pressing Enter.
		// Edge case: a stale candidate existed before the no-match query.
		// Dependencies: this test uses temp agent files, temp selected-agent state, and an in-memory custom UI component with input simulation.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "coder",
				description: "Writes code",
				body: "Coder system prompt",
			});
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const selectionCtx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("coder", selectionCtx);

			const dialogCtx = createCommandContext(
				"/tmp/project",
				undefined,
				[],
				undefined,
				["missing", "\n"],
			);
			await getCommand(pi, "agent").handler("", dialogCtx);

			const renderedAfterSearch = dialogCtx.customCalls[1]?.renderedLines ?? [];
			expect(renderedAfterSearch).toContain("  No matching agents");
			expect(dialogCtx.customCompletions).toEqual([]);
			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "coder",
			});
		});
	});

	test("selects an agent through Ctrl+Alt+A", async () => {
		// Purpose: keyboard shortcut must use the same selection behavior as /agent.
		// Input and expected output: selector returns reviewer, state stores reviewer, and prompt contribution changes.
		// Edge case: selection by option value must map back to the selected agent ID.
		// Dependencies: this test uses temp agent files and an in-memory shortcut context.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project", "reviewer");
			mainAgentSelection(pi);

			await getShortcut(pi, "ctrl+alt+a").handler(ctx);

			expect(await readOnlyStateFile(agentDir)).toEqual({
				cwd: "/tmp/project",
				activeAgentId: "reviewer",
			});
			const result = await getBeforeAgentStartHandler(pi)(
				{
					type: "before_agent_start",
					systemPrompt: "Base prompt",
				},
				ctx,
			);
			expect(result).toEqual({
				systemPrompt: "Base prompt\n\nReviewer system prompt",
			});
		});
	});

	test("reports invalid selected-agent state without applying stale model or tools", async () => {
		// Purpose: invalid state must fail closed instead of being silently migrated or applied.
		// Input and expected output: current-cwd state with unsupported model field produces a main-agent-selection warning and no model/tool calls.
		// Edge case: the state file exists under the selected-agent state directory but violates the strict schema.
		// Dependencies: this test uses temp state and an in-memory session_start context.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeLegacySelectedAgentState(agentDir, "/tmp/project", {
				cwd: "/tmp/project",
				activeAgentId: "builder",
				model: "bad",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}

			await sessionStart({ type: "session_start", reason: "startup" }, ctx);

			expect(ctx.notifications).toHaveLength(1);
			expect(ctx.notifications[0]?.message).toStartWith(
				"[main-agent-selection]",
			);
			expect(ctx.notifications[0]?.type).toBe("warning");
			expect(pi.setModelCalls).toEqual([]);
			expect(pi.activeToolCalls).toEqual([]);
		});
	});

	test("resolves thinking unsupported by the configured model before application", async () => {
		// Purpose: agent selection must apply a level supported by the configured model.
		// Input and expected output: a non-reasoning model resolves high to off without a warning.
		// Edge case: the agent supplies both a model ID and thinking level.
		// Dependencies: this test uses an isolated agent file and a fake model registry.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = { ...createModel("openai", "gpt-test"), reasoning: false };
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
				model: { id: "openai/gpt-test", thinking: "high" },
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("builder", ctx);

			expect(pi.setModelCalls).toEqual([model]);
			expect(pi.thinkingCalls).toEqual(["off"]);
			expect(ctx.notifications).toEqual([]);
		});
	});

	test("fails closed when model application fails", async () => {
		// Purpose: a selected agent must not publish prompt, tools, thinking, or runtime contribution when its configured model cannot be applied.
		// Input and expected output: setModel returns false, selection reports a warning, and no runtime contribution is applied.
		// Edge case: the agent also defines thinking and tools, which must remain unapplied after model failure.
		// Dependencies: this test uses a fake model registry and fake setModel result.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai", "gpt-test");
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
				model: { id: "openai/gpt-test", thinking: "high" },
				tools: ["write"],
			});
			const pi = createExtensionApiFake({ setModelResult: false });
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("builder", ctx);

			expect(ctx.notifications[0]?.message).toStartWith(
				"[main-agent-selection]",
			);
			expect(ctx.notifications[0]?.type).toBe("warning");
			expect(pi.thinkingCalls).toEqual([]);
			expect(pi.activeToolCalls).toEqual([]);
			expect(ctx.statusCalls).toEqual([]);
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();
		});
	});

	test("resolves model IDs that contain slash characters after the provider", async () => {
		// Purpose: valid pi model IDs may contain slash characters after the provider segment.
		// Input and expected output: openrouter/ai21/jamba-large-1.7 resolves to provider openrouter and model ID ai21/jamba-large-1.7.
		// Edge case: only the first slash separates provider from model ID.
		// Dependencies: this test uses a fake model registry with a slash-containing model ID.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openrouter", "ai21/jamba-large-1.7");
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
				model: { id: "openrouter/ai21/jamba-large-1.7" },
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("builder", ctx);

			expect(ctx.notifications).toEqual([]);
			expect(pi.setModelCalls).toEqual([model]);
		});
	});

	test("reports missing model aliases during agent selection", async () => {
		// Purpose: model aliases that do not exist in model-aliases config must fail with a clear runtime warning.
		// Input and expected output: an agent with unresolved alias fails selection, while a valid agent remains selectable.
		// Edge case: model.thinking-only agents remain valid because model.id is optional.
		// Dependencies: this test writes temporary Markdown agent files only.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "broken",
				description: "Broken model id",
				body: "Broken prompt",
				model: { id: "missing-provider-separator" },
			});
			await writeAgent(agentDir, {
				id: "valid",
				description: "Valid agent",
				body: "Valid prompt",
				model: { thinking: "high" },
			});
			const pi = createExtensionApiFake();
			const model = createModel("openai", "gpt-test");
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("broken", ctx);

			expect(ctx.notifications).toEqual([
				{
					message:
						"[main-agent-selection] model alias missing-provider-separator was not found",
					type: "warning",
				},
			]);
			await getCommand(pi, "agent").handler("valid", ctx);
			expect(pi.thinkingCalls).toEqual(["high"]);
		});
	});

	test("uses hash-based selected-agent state filenames for long working directories", async () => {
		// Purpose: selected-agent state filenames must stay below filesystem name-length limits for long working directories.
		// Input and expected output: a long cwd writes one fixed-length hash filename.
		// Edge case: the raw cwd would be too long for an encodeURIComponent-based filename.
		// Dependencies: this test writes only isolated selected-agent state files and temp agent definitions.
		await withIsolatedAgentDir(async (agentDir) => {
			const longProjectDir = join(tmpdir(), "p".repeat(140), "q".repeat(140));
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(longProjectDir);
			mainAgentSelection(pi);

			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}
			await sessionStart({ type: "session_start", reason: "startup" }, ctx);

			expect(ctx.notifications).toEqual([]);
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();
			await getCommand(pi, "agent").handler("builder", ctx);
			const stateDir = join(
				agentDir,
				"agent-suite",
				"agent-selection",
				"state",
			);
			const files = await readdir(stateDir);
			const hashFileName = selectedAgentStateFileName(longProjectDir);

			expect(files).toContain(hashFileName);
			expect(Buffer.byteLength(hashFileName, "utf8")).toBeLessThanOrEqual(255);
			expect(
				JSON.parse(await readFile(join(stateDir, hashFileName), "utf8")),
			).toEqual({ cwd: longProjectDir, activeAgentId: "builder" });
		});
	});

	test("does not read legacy encodeURIComponent selected-agent state filenames", async () => {
		// Purpose: selected-agent state reads must use only the hash-based filename format.
		// Input and expected output: a matching legacy encoded state file exists but selected-agent state remains unset.
		// Edge case: the legacy file content is otherwise valid for the current cwd.
		// Dependencies: this test writes only isolated selected-agent state files and temp agent definitions.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "builder",
				description: "Builds code",
				body: "Builder system prompt",
			});
			await mkdir(join(agentDir, "agent-selection", "state"), {
				recursive: true,
			});
			await writeFile(
				join(
					agentDir,
					"agent-selection",
					"state",
					`${encodeURIComponent("/tmp/project")}.json`,
				),
				JSON.stringify({ cwd: "/tmp/project", activeAgentId: "builder" }),
			);
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}
			await sessionStart({ type: "session_start", reason: "startup" }, ctx);

			expect(ctx.notifications).toEqual([]);
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();
		});
	});

	test("clears previous runtime contribution when a later model application fails", async () => {
		// Purpose: fail-closed behavior must remove stale prompt, tools, and runtime contribution from the previous agent.
		// Input and expected output: first agent succeeds, second agent setModel returns false, baseline tools and empty prompt are restored.
		// Edge case: the previous agent had both prompt and restricted tools.
		// Dependencies: this test uses ordered fake setModel results and fake active-tool state.
		await withIsolatedAgentDir(async (agentDir) => {
			const writerModel = createModel("openai", "writer");
			const brokenModel = createModel("openai", "broken");
			await writeAgent(agentDir, {
				id: "writer",
				description: "Writes code",
				body: "Writer prompt",
				model: { id: "openai/writer" },
				tools: ["write"],
			});
			await writeAgent(agentDir, {
				id: "broken",
				description: "Broken model",
				body: "Broken prompt",
				model: { id: "openai/broken" },
				tools: ["bash"],
			});
			const pi = createExtensionApiFake({
				activeTools: ["read", "write"],
				setModelResults: [true, false],
			});
			const ctx = createCommandContext("/tmp/project", undefined, [
				writerModel,
				brokenModel,
			]);
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("writer", ctx);
			await getCommand(pi, "agent").handler("broken", ctx);

			expect(ctx.notifications[0]?.message).toStartWith(
				"[main-agent-selection]",
			);
			expect(pi.activeToolCalls).toEqual([["write"], ["read", "write"]]);
			expect(ctx.statusCalls).toEqual([]);
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toBeUndefined();
		});
	});

	test("ignores invalid state files for other working directories", async () => {
		// Purpose: one corrupt project state must not block valid restoration for the current working directory.
		// Input and expected output: unrelated invalid state is ignored, current state restores reviewer.
		// Edge case: both files live under the same selected-agent state directory.
		// Dependencies: this test uses deterministic temp state files and temp agent files.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "reviewer",
				description: "Reviews code",
				body: "Reviewer system prompt",
			});
			await mkdir(join(agentDir, "agent-selection", "state"), {
				recursive: true,
			});
			await writeFile(
				join(
					agentDir,
					"agent-selection",
					"state",
					selectedAgentStateFileName("/tmp/other"),
				),
				"{",
			);
			await writeFile(
				join(
					agentDir,
					"agent-selection",
					"state",
					selectedAgentStateFileName("/tmp/project"),
				),
				JSON.stringify({ cwd: "/tmp/project", activeAgentId: "reviewer" }),
			);
			const pi = createExtensionApiFake();
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);
			const sessionStart = pi.handlers.find(
				(item) => item.eventName === "session_start",
			)?.handler;
			if (typeof sessionStart !== "function") {
				throw new Error("expected session_start handler to be registered");
			}

			await sessionStart({ type: "session_start", reason: "startup" }, ctx);

			expect(ctx.notifications).toEqual([]);
			expect(
				await getBeforeAgentStartHandler(pi)(
					{ systemPrompt: "Base prompt" },
					ctx,
				),
			).toEqual({
				systemPrompt: "Base prompt\n\nReviewer system prompt",
			});
		});
	});

	test("normalizes cwd before writing and restoring selected-agent state", async () => {
		// Purpose: state ownership must be per normalized working directory, not per raw cwd string.
		// Input and expected output: selecting from a path with `..` stores and restores the normalized project path.
		// Edge case: restore uses a different representation of the same path.
		// Dependencies: this test uses real temporary directories for path normalization.
		await withIsolatedAgentDir(async (agentDir) => {
			const projectDir = await mkdtemp(
				join(tmpdir(), "pi-main-agent-project-"),
			);
			try {
				const nestedDir = join(projectDir, "nested");
				await mkdir(nestedDir);
				await writeAgent(agentDir, {
					id: "builder",
					description: "Builds code",
					body: "Builder system prompt",
				});
				const pi = createExtensionApiFake();
				const rawCtx = createCommandContext(`${nestedDir}/..`);
				mainAgentSelection(pi);

				await getCommand(pi, "agent").handler("builder", rawCtx);

				expect(await readOnlyStateFile(agentDir)).toEqual({
					cwd: projectDir,
					activeAgentId: "builder",
				});
				const restoreCtx = createCommandContext(projectDir);
				const sessionStart = pi.handlers.find(
					(item) => item.eventName === "session_start",
				)?.handler;
				if (typeof sessionStart !== "function") {
					throw new Error("expected session_start handler to be registered");
				}

				await sessionStart(
					{ type: "session_start", reason: "startup" },
					restoreCtx,
				);

				expect(restoreCtx.notifications).toEqual([]);
			} finally {
				await rm(projectDir, { recursive: true, force: true });
			}
		});
	});

	test("warns about malformed agent files while selecting valid agents", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await mkdir(join(agentDir, "agents"), { recursive: true });
			const brokenPath = join(agentDir, "agents", "broken.md");
			await writeFile(brokenPath, "---\nmodel: [\n---\n");
			await writeAgent(agentDir, {
				id: "valid",
				description: "Valid agent",
				body: "",
			});
			const pi = createExtensionApiFake();
			const ctx = createCommandContext(agentDir);
			mainAgentSelection(pi);
			await getCommand(pi, "agent").handler("valid", ctx);
			expect(ctx.notifications).toHaveLength(1);
			expect(ctx.notifications[0]?.type).toBe("warning");
			expect(ctx.notifications[0]?.message).toContain(brokenPath);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent
					?.id,
			).toBe("valid");
		});
	});

	test("restores baseline active tools when switching to an agent without tools", async () => {
		// Purpose: omitted tools must not leak a previous agent-specific tool policy.
		// Input and expected output: first agent applies write-only tools, second agent without tools restores baseline tools.
		// Edge case: baseline tools are captured before the first selected-agent contribution.
		// Dependencies: this test observes active-tool calls through the shared runtime composition fake.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "writer",
				description: "Writes code",
				body: "Writer prompt",
				tools: ["write"],
			});
			await writeAgent(agentDir, {
				id: "planner",
				description: "Plans work",
				body: "Planner prompt",
			});
			const pi = createExtensionApiFake({
				activeTools: ["read", "bash", "write"],
			});
			const ctx = createCommandContext("/tmp/project");
			mainAgentSelection(pi);

			await getCommand(pi, "agent").handler("writer", ctx);
			await getCommand(pi, "agent").handler("planner", ctx);

			expect(pi.activeToolCalls).toEqual([
				["write"],
				["read", "bash", "write"],
			]);
		});
	});

	describe("--agent CLI flag (ephemeral selection)", () => {
		test("applies agent from flag to runtime composition without disk persistence", async () => {
			await withIsolatedAgentDir(async (agentDir) => {
				await writeAgent(agentDir, {
					id: "reviewer",
					description: "Reviews code",
					body: "Reviewer prompt",
				});

				const pi = createExtensionApiFake({
					flagValues: new Map([["agent", "reviewer"]]),
					activeTools: ["read", "bash"],
				});
				const ctx = createCommandContext("/tmp/project");
				mainAgentSelection(pi);

				await getHandler(pi, "session_start")(
					{ type: "session_start", reason: "startup" },
					ctx,
				);

				const contribution =
					getAgentRuntimeComposition(pi).getSelectedAgentContribution();
				expect(contribution?.agent?.id).toBe("reviewer");
			});
		});

		test("clears selected-agent contribution when flag value is 'none'", async () => {
			await withIsolatedAgentDir(async () => {
				const pi = createExtensionApiFake({
					flagValues: new Map([["agent", "none"]]),
					activeTools: ["read", "bash"],
				});
				const ctx = createCommandContext("/tmp/project");
				mainAgentSelection(pi);

				await getHandler(pi, "session_start")(
					{ type: "session_start", reason: "startup" },
					ctx,
				);

				const contribution =
					getAgentRuntimeComposition(pi).getSelectedAgentContribution();
				expect(contribution).toBeUndefined();
			});
		});

		test("reports error for unknown agent ID and does not apply any agent", async () => {
			await withIsolatedAgentDir(async (agentDir) => {
				await writeAgent(agentDir, {
					id: "reviewer",
					description: "Reviews code",
					body: "Reviewer prompt",
				});

				const pi = createExtensionApiFake({
					flagValues: new Map([["agent", "nonexistent"]]),
					activeTools: ["read", "bash"],
				});
				const ctx = createCommandContext("/tmp/project", undefined, [], false);
				mainAgentSelection(pi);

				await getHandler(pi, "session_start")(
					{ type: "session_start", reason: "startup" },
					ctx,
				);

				const contribution =
					getAgentRuntimeComposition(pi).getSelectedAgentContribution();
				expect(contribution).toBeUndefined();
			});
		});

		test("does not process flag in child subagent process", async () => {
			await withIsolatedAgentDir(async (agentDir) => {
				const previousSubagentId = process.env[SUBAGENT_AGENT_ID_ENV];
				process.env[SUBAGENT_AGENT_ID_ENV] = "child-subagent";

				try {
					await writeAgent(agentDir, {
						id: "reviewer",
						description: "Reviews code",
						body: "Reviewer prompt",
					});

					const pi = createExtensionApiFake({
						flagValues: new Map([["agent", "reviewer"]]),
						activeTools: ["read", "bash"],
					});
					const ctx = createCommandContext("/tmp/project");
					mainAgentSelection(pi);

					await getHandler(pi, "session_start")(
						{ type: "session_start", reason: "startup" },
						ctx,
					);

					const contribution =
						getAgentRuntimeComposition(pi).getSelectedAgentContribution();
					expect(contribution).toBeUndefined();
				} finally {
					if (previousSubagentId === undefined) {
						delete process.env[SUBAGENT_AGENT_ID_ENV];
					} else {
						process.env[SUBAGENT_AGENT_ID_ENV] = previousSubagentId;
					}
				}
			});
		});
	});
});

describe("process with a launched subagent", () => {
	const launchedContribution = {
		prompt: "Launched prompt",
		agent: { id: "Launched" },
	};

	/** Creates a fake pi whose composition reports a launched subagent and holds its slot. */
	function createLaunchedPi(options: ExtensionApiFakeOptions = {}) {
		const pi = createExtensionApiFake(options);
		const composition = getAgentRuntimeComposition(pi);
		composition.setLaunchedSubagentResolver(() => "Launched");
		composition.setSelectedAgentContribution(launchedContribution);
		return pi;
	}

	test("keeps the launched agent over the --agent flag and the saved main agent", async () => {
		// Purpose: only the subagent definition shapes the agent of a launched process.
		// Input and expected output: a saved main agent and flag --agent name Reviewer, and the slot still holds the launched agent without model, thinking, or tool calls.
		// Edge case: the restoration reads the same state file that a previous process wrote.
		// Dependencies: isolated state, the composition resolver of the launch flag.
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai", "gpt-test");
			await writeAgent(agentDir, {
				id: "Reviewer",
				description: "Reviews code",
				body: "Reviewer prompt",
				model: { id: "openai/gpt-test", thinking: "high" },
				tools: ["read"],
			});
			const previousPi = createExtensionApiFake();
			mainAgentSelection(previousPi);
			await getCommand(previousPi, "agent").handler(
				"Reviewer",
				createCommandContext("/tmp/project", undefined, [model]),
			);
			const pi = createLaunchedPi({
				flagValues: new Map([["agent", "Reviewer"]]),
			});
			const toolCalls = pi.activeToolCalls.length;
			const ctx = createCommandContext("/tmp/project", undefined, [model]);
			mainAgentSelection(pi);

			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);

			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBe(launchedContribution);
			expect(pi.setModelCalls).toEqual([]);
			expect(pi.thinkingCalls).toEqual([]);
			expect(pi.activeToolCalls).toHaveLength(toolCalls);
			expect(ctx.notifications).toEqual([]);
			expect(await getHandler(pi, "input")({}, ctx)).toEqual({
				action: "continue",
			});
		});
	});

	test("shares the --agent value through the composition", async () => {
		// Purpose: main-agent-selection alone reads flag --agent, and run-subagent needs its value to report both flags.
		// Input and expected output: the composition reports the flag value that main-agent-selection owns; an absent flag reads as no value.
		// Edge case: a boolean flag value reads as no value, and the value is read at call time.
		// Dependencies: isolated state and the composition resolver of the agent flag.
		await withIsolatedAgentDir(async () => {
			const pi = createExtensionApiFake();
			const composition = getAgentRuntimeComposition(pi);
			mainAgentSelection(pi);

			expect(composition.getAgentFlagId()).toBeUndefined();
			pi.flagValues.set("agent", true);
			expect(composition.getAgentFlagId()).toBeUndefined();
			pi.flagValues.set("agent", "Reviewer");
			expect(composition.getAgentFlagId()).toBe("Reviewer");
		});
	});

	test("rejects /agent, /agent none, and the shortcut without opening the selector or changing state", async () => {
		// Purpose: selection commands must not replace or clear the launched agent.
		// Input and expected output: each selection entry reports one warning, opens no selector, and leaves the slot and the saved state unchanged.
		// Edge case: an explicit ID of an existing main agent is rejected too.
		// Dependencies: isolated registry and state, the composition resolver of the launch flag.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeAgent(agentDir, {
				id: "Reviewer",
				description: "Reviews code",
				body: "Reviewer prompt",
			});
			const pi = createLaunchedPi();
			const ctx = createCommandContext("/tmp/project", "Reviewer", [], true);
			mainAgentSelection(pi);
			await getHandler(pi, "session_start")(
				{ type: "session_start", reason: "startup" },
				ctx,
			);

			await getCommand(pi, "agent").handler("Reviewer", ctx);
			await getCommand(pi, "agent").handler("none", ctx);
			await getCommand(pi, "agent").handler("", ctx);
			await getShortcut(pi, "ctrl+alt+a").handler(ctx);

			expect(ctx.notifications.map((entry) => entry.type)).toEqual([
				"warning",
				"warning",
				"warning",
				"warning",
			]);
			expect(ctx.customCalls).toEqual([]);
			expect(
				getAgentRuntimeComposition(pi).getSelectedAgentContribution(),
			).toBe(launchedContribution);
			expect(pi.setModelCalls).toEqual([]);
			await expect(
				readSelectedStateBytes(agentDir, "/tmp/project"),
			).rejects.toThrow();
		});
	});
});
