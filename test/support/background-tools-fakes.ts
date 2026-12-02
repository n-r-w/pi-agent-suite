import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { join, resolve } from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	Model,
	ToolCall,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	type AgentSession,
	type AgentSessionEvent,
	type CompactionResult,
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	type EventBus,
	type ExtensionAPI,
	type ExtensionError,
	type ExtensionFactory,
	type ExtensionUIContext,
	type PromptOptions,
	type SessionBeforeCompactEvent,
	SessionManager,
	SettingsManager,
	type TerminalInputHandler,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { createTempDir } from "./temp-dir.ts";

const ZERO = 0;
const ONE = 1;
const TWO = 2;
const HEX_RADIX = 16;
const SLICE_START_AFTER_PREFIX = 1;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_INTERNAL_ERROR = 500;
const DEFAULT_WAIT_MS = 3_000;
const DEFAULT_WIDGET_WIDTH = 80;
const CONTEXT_WINDOW_TOKENS = 64_000;
const MAX_OUTPUT_TOKENS = 4_096;
const SEED_REPEAT_COUNT = 220;
const SEED_INPUT_TOKENS = 4_000;
const SEED_OUTPUT_TOKENS = 100;
const COMPACTION_RESERVE_TOKENS = 200;
const COMPACTION_KEEP_RECENT_TOKENS = 200;
const EXECUTABLE_FILE_MODE = 0o755;
const LOCALHOST_HOST = "127.0.0.1";
const PORT_EPHEMERAL = 0;
const MILLIS_PER_SECOND = 1_000;
const BASH_WAIT_POLL_EXIT_SIGINT = 130;
const BASH_WAIT_POLL_EXIT_SIGTERM = 143;
const ONE_BY_ONE_PNG_HEX =
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082";

const PROVIDER_ID = "e2e-test";
const TEXT_MODEL_ID = "fake";
const VISION_MODEL_ID = "fake-vision";
const API_KEY_VALUE = "e2e-test-key";
const PACKAGE_DIR = resolve(import.meta.dir, "../..");
const DEFAULT_PI_PACKAGE_DIR = resolve(PACKAGE_DIR, "pi-package");

export interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
	readonly reject: (error: Error) => void;
	readonly isSettled: () => boolean;
}

export interface BackgroundToolOverrideConfig {
	readonly enabled?: boolean;
	readonly waitTimeoutSeconds?: number;
}

export interface BackgroundToolsConfigInput {
	readonly enabled?: boolean;
	readonly waitTimeoutSeconds?: number;
	readonly deliverAs?: "followUp" | "steer" | "nextTurn";
	readonly shortcut?: string;
	readonly abortOnEscape?: boolean;
	readonly tools?: Readonly<Record<string, BackgroundToolOverrideConfig>>;
}

export interface ScriptedStreamTurnInfo {
	readonly callIndex: number;
	readonly messages: readonly AgentMessage[];
	readonly toolNames: readonly string[];
	readonly signal: AbortSignal | undefined;
	readonly model: Model<"openai-completions">;
	readonly controlUrl: string;
	readonly imagePath: string;
}

export type ScriptedStreamHandler = (
	info: ScriptedStreamTurnInfo,
) => AssistantMessage | Promise<AssistantMessage>;

export interface ToolCallSpec {
	readonly id: string;
	readonly name: string;
	readonly arguments: ToolCall["arguments"];
}

export interface AuxLlmResponseSpec {
	readonly text?: string;
	readonly errorStatus?: number;
	readonly gateKey?: string;
}

export interface WorkerPlanSpec {
	readonly gateKey?: string;
	readonly replyText?: string;
	readonly errorStop?: boolean;
	readonly exitCode?: number;
	readonly hangUntilAbort?: boolean;
	readonly councilConsensus?: boolean;
}

export interface CompactionControlDecision {
	readonly cancel?: boolean;
	readonly summary?: string;
}

export interface CompactionHookContext {
	readonly event: SessionBeforeCompactEvent;
	readonly branchEntries: readonly ReturnType<
		SessionManager["getBranch"]
	>[number][];
}

export interface FakeUIState {
	readonly terminalHandlers: Set<TerminalInputHandler>;
	readonly statuses: Map<string, string | undefined>;
	readonly widgets: Map<string, readonly string[]>;
	readonly notifications: readonly {
		readonly message: string;
		readonly type: string;
	}[];
	pressTerminalKey(data: string): boolean;
	refreshWidget(key: string): readonly string[] | undefined;
	createUIContext(): ExtensionUIContext;
}

export interface ControlAndAuxServer {
	readonly baseUrl: string;
	readonly controlUrl: string;
	waitForGateStarted(key: string, timeoutMs?: number): Promise<void>;
	waitForGateAborted(key: string, timeoutMs?: number): Promise<void>;
	releaseGate(key: string, body?: string, status?: number): void;
	wasGateAborted(key: string): boolean;
	enqueueAuxLlm(spec: AuxLlmResponseSpec): void;
	enqueueWorkerPlan(spec: WorkerPlanSpec): void;
	auxRequestCount(): number;
	abortAllGates(): void;
	close(): Promise<void>;
}

export interface BackgroundE2ESandboxOptions {
	readonly backgroundToolsConfig?: BackgroundToolsConfigInput;
	readonly defaultTools?: readonly string[];
	readonly tools?: readonly string[];
	readonly excludeTools?: readonly string[];
	readonly completionSoundEnabled?: boolean;
	readonly cmuxEnabled?: boolean;
	readonly enableVision?: boolean;
	readonly enableCouncil?: boolean;
	readonly enableMcp?: boolean;
	readonly enableConsultAdvisor?: boolean;
	readonly childAgentProcess?: boolean;
	readonly uiMode?: "tui" | "rpc" | "print";
	readonly previousPath?: string;
	readonly seedCompactionHistory?: boolean;
	readonly triggerReserveTokens?: number;
	readonly extensionFactory?: ExtensionFactory;
	readonly onStreamCall: ScriptedStreamHandler;
	readonly onBeforeCompact?: (
		ctx: CompactionHookContext,
	) => Promise<CompactionControlDecision | undefined>;
}

export interface BackgroundE2ESandbox {
	readonly rootDir: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly suiteDir: string;
	readonly binDir: string;
	readonly stateDir: string;
	readonly controlServer: ControlAndAuxServer;
	readonly envOverrides: Readonly<Record<string, string>>;
	readonly imagePath: string;
	writeSuiteConfig(extensionDir: string, config: unknown): void;
	startSession(): Promise<BackgroundE2EHarness>;
	disposeTempOnly(): Promise<void>;
}

export interface BackgroundE2EHarness {
	readonly sandbox: BackgroundE2ESandbox;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly eventBus: EventBus;
	readonly events: readonly AgentSessionEvent[];
	readonly extensionErrors: readonly ExtensionError[];
	readonly ui: FakeUIState;
	readonly model: Model<"openai-completions">;
	readonly streamCalls: () => number;
	readonly streamHistories: () => readonly (readonly AgentMessage[])[];
	readonly recordedCmuxCalls: () => readonly (readonly string[])[];
	readonly recordedSoundCalls: () => readonly (readonly string[])[];
	promptAndWait(text: string, options?: PromptOptions): Promise<void>;
	promptWithTimeout(
		text: string,
		timeoutMs: number,
		options?: PromptOptions,
	): Promise<void>;
	waitForEvent(
		predicate: (event: AgentSessionEvent) => boolean,
		timeoutMs?: number,
	): Promise<AgentSessionEvent>;
	waitForSettledCount(targetCount: number, timeoutMs?: number): Promise<void>;
	waitForActiveToolNames(
		names: readonly string[],
		timeoutMs?: number,
	): Promise<void>;
	waitForStatusWidget(
		predicate: (lines: readonly string[]) => boolean,
		timeoutMs?: number,
	): Promise<void>;
	waitForSoundCalls(minCount: number, timeoutMs?: number): Promise<void>;
	shutdownAndDispose(): Promise<void>;
}

interface PendingGateEntry {
	readonly started: Deferred<void>;
	readonly abortedDeferred: Deferred<void>;
	response: ServerResponse | undefined;
	aborted: boolean;
	released: { readonly body: string; readonly status: number } | undefined;
}

interface WidgetEntry {
	lines: readonly string[];
	readonly factory:
		| ((
				tui: TUI,
				theme: Theme,
		  ) => Component & {
				dispose?(): void;
		  })
		| undefined;
}

/** Creates a manually resolvable deferred promise. */
export function createDeferred<T>(): Deferred<T> {
	let settled = false;
	let resolveFn: (value: T) => void = () => undefined;
	let rejectFn: (error: Error) => void = () => undefined;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolveFn = resolvePromise;
		rejectFn = rejectPromise;
	});
	return {
		promise,
		resolve(value: T): void {
			if (!settled) {
				settled = true;
				resolveFn(value);
			}
		},
		reject(error: Error): void {
			if (!settled) {
				settled = true;
				rejectFn(error);
			}
		},
		isSettled(): boolean {
			return settled;
		},
	};
}

/** Builds an AssistantMessage containing one or more tool calls. */
export function assistantToolCallMessage(
	model: Model<"openai-completions">,
	calls: readonly ToolCallSpec[],
): AssistantMessage {
	const toolCalls: ToolCall[] = calls.map((call) => ({
		type: "toolCall",
		id: call.id,
		name: call.name,
		arguments: call.arguments,
	}));
	return {
		role: "assistant",
		content: toolCalls,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

/** Builds an AssistantMessage containing a text response. */
export function assistantTextMessage(
	model: Model<"openai-completions">,
	text: string,
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

/** Builds a fast deterministic bash command that waits on an HTTP control gate. */
export function gateBashCommand(
	controlUrl: string,
	gateKey: string,
	options: {
		readonly exitCode?: number;
		readonly stdout?: string;
		readonly partialStdout?: string;
	} = {},
): string {
	const exitCode = options.exitCode ?? ZERO;
	const stdout = options.stdout ?? "gate-finished";
	const partialStdout = options.partialStdout ?? "";
	const script = [
		`const ctrl = new AbortController();`,
		`process.on("SIGTERM", () => { ctrl.abort(); process.exit(${BASH_WAIT_POLL_EXIT_SIGTERM}); });`,
		`process.on("SIGINT", () => { ctrl.abort(); process.exit(${BASH_WAIT_POLL_EXIT_SIGINT}); });`,
		partialStdout.length > ZERO
			? `process.stdout.write(${JSON.stringify(partialStdout)});`
			: "",
		`try {`,
		`  const res = await fetch(${JSON.stringify(`${controlUrl}/wait/${encodeURIComponent(gateKey)}`)}, { signal: ctrl.signal });`,
		`  await res.text();`,
		`} catch { process.exit(${BASH_WAIT_POLL_EXIT_SIGTERM}); }`,
		stdout.length > ZERO
			? `process.stdout.write(${JSON.stringify(stdout)});`
			: "",
		`process.exit(${exitCode});`,
	]
		.filter((line) => line.length > ZERO)
		.join(" ");
	return `bun -e ${JSON.stringify(script)}`;
}

/** Builds a fast bash command that completes synchronously without waiting. */
export function fastBashCommand(stdout: string, exitCode = ZERO): string {
	const script = `process.stdout.write(${JSON.stringify(stdout)}); process.exit(${exitCode});`;
	return `bun -e ${JSON.stringify(script)}`;
}

/** Creates the isolated sandbox directories, control server, and PATH shims before env mutation. */
export async function prepareBackgroundE2ESandbox(
	options: BackgroundE2ESandboxOptions,
): Promise<BackgroundE2ESandbox> {
	const temp = createTempDir("pi-bg-e2e-");
	const dirs = createSandboxDirectories(temp.path);
	const controlServer = await startControlAndAuxServer();
	const imagePath = join(dirs.cwd, "sample.png");
	writeFileSync(imagePath, Buffer.from(ONE_BY_ONE_PNG_HEX, "hex"));
	writeSandboxConfigs(dirs, controlServer, options);
	writeFakeBinaries(dirs, controlServer.controlUrl);
	const pathPrefix = options.previousPath
		? `${dirs.binDir}:${options.previousPath}`
		: dirs.binDir;
	const envOverrides: Record<string, string> = {
		PI_CODING_AGENT_DIR: dirs.agentDir,
		PI_AGENT_SUITE_DIR: dirs.suiteDir,
		PATH: pathPrefix,
	};
	if (options.childAgentProcess) {
		envOverrides["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"] = "1";
	}
	return buildSandboxObject({
		tempRemove: temp.remove,
		dirs,
		controlServer,
		envOverrides,
		imagePath,
		options,
	});
}

function buildSandboxObject(input: {
	readonly tempRemove: () => void;
	readonly dirs: SandboxDirectories;
	readonly controlServer: ControlAndAuxServer;
	readonly envOverrides: Readonly<Record<string, string>>;
	readonly imagePath: string;
	readonly options: BackgroundE2ESandboxOptions;
}): BackgroundE2ESandbox {
	const sandbox: BackgroundE2ESandbox = {
		rootDir: input.dirs.rootDir,
		cwd: input.dirs.cwd,
		agentDir: input.dirs.agentDir,
		suiteDir: input.dirs.suiteDir,
		binDir: input.dirs.binDir,
		stateDir: input.dirs.stateDir,
		controlServer: input.controlServer,
		envOverrides: input.envOverrides,
		imagePath: input.imagePath,
		writeSuiteConfig(extensionDir: string, config: unknown): void {
			const dir = join(input.dirs.suiteDir, extensionDir);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "config.json"), JSON.stringify(config));
		},
		startSession(): Promise<BackgroundE2EHarness> {
			return startHarnessSession(sandbox, input.options);
		},
		async disposeTempOnly(): Promise<void> {
			await input.controlServer.close();
			input.tempRemove();
		},
	};
	return sandbox;
}

interface SandboxDirectories {
	readonly rootDir: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly suiteDir: string;
	readonly binDir: string;
	readonly stateDir: string;
}

function createSandboxDirectories(rootDir: string): SandboxDirectories {
	const cwd = join(rootDir, "cwd");
	const agentDir = join(rootDir, "agent");
	const suiteDir = join(rootDir, "suite");
	const binDir = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(suiteDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	return { rootDir, cwd, agentDir, suiteDir, binDir, stateDir };
}

function writeSandboxConfigs(
	dirs: SandboxDirectories,
	controlServer: ControlAndAuxServer,
	options: BackgroundE2ESandboxOptions,
): void {
	writeAgentConfigFiles(
		dirs,
		controlServer.baseUrl,
		options.triggerReserveTokens,
	);
	writeOptionalSuiteConfigs(dirs, controlServer.controlUrl, options);
	writeSubagentAgentFile(dirs.suiteDir, dirs.cwd);
}

function writeAgentConfigFiles(
	dirs: SandboxDirectories,
	baseUrl: string,
	reserveTokens = COMPACTION_RESERVE_TOKENS,
): void {
	writeFileSync(
		join(dirs.agentDir, "settings.json"),
		JSON.stringify({
			compaction: {
				enabled: false,
				reserveTokens,
				keepRecentTokens: COMPACTION_KEEP_RECENT_TOKENS,
			},
			retry: { enabled: false },
			packages: [],
		}),
	);
	writeFileSync(
		join(dirs.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[PROVIDER_ID]: {
					baseUrl,
					api: "openai-completions",
					apiKey: API_KEY_VALUE,
					models: [
						createModelSpec(TEXT_MODEL_ID, ["text"], baseUrl),
						createModelSpec(VISION_MODEL_ID, ["text", "image"], baseUrl),
					],
				},
			},
		}),
	);
}

function writeOptionalSuiteConfigs(
	dirs: SandboxDirectories,
	controlUrl: string,
	options: BackgroundE2ESandboxOptions,
): void {
	writeJsonConfig(dirs.suiteDir, "custom-compaction", { enabled: false });
	writeJsonConfig(dirs.suiteDir, "compaction-trigger", {
		enabled: options.triggerReserveTokens !== undefined,
		tolerancePercent: 0,
	});
	if (options.backgroundToolsConfig !== undefined) {
		writeJsonConfig(
			dirs.suiteDir,
			"background-tools",
			options.backgroundToolsConfig,
		);
	}
	writeJsonConfig(dirs.suiteDir, "completion-sound", {
		enabled: options.completionSoundEnabled ?? true,
		command: join(dirs.binDir, "fake-sound"),
		args: ["--played"],
	});
	writeJsonConfig(dirs.suiteDir, "cmux", {
		enabled: options.cmuxEnabled ?? true,
	});
	if (options.enableConsultAdvisor ?? true) {
		writeJsonConfig(dirs.suiteDir, "consult-advisor", {
			enabled: true,
			model: { id: `${PROVIDER_ID}/${TEXT_MODEL_ID}` },
			retry: { enabled: false },
		});
	}
	if (options.enableVision) {
		writeJsonConfig(dirs.suiteDir, "vision", {
			enabled: true,
			model: { id: `${PROVIDER_ID}/${VISION_MODEL_ID}` },
			compression: { enabled: false },
			retry: { enabled: false },
		});
	}
	if (options.enableCouncil) {
		writeJsonConfig(dirs.suiteDir, "convene-council", {
			enabled: true,
			participantIterationLimit: ONE,
			responseDefectRetries: ZERO,
		});
	}
	if (options.enableMcp) {
		const mcpScriptPath = join(dirs.stateDir, "fake-mcp.mjs");
		writeFakeMcpScript(mcpScriptPath, controlUrl);
		writeJsonConfig(dirs.suiteDir, "mcp-wrapper", {
			settings: { enabled: true },
			mcpServers: {
				fake: {
					type: "stdio",
					command: process.execPath,
					args: [mcpScriptPath],
					env: {},
				},
			},
		});
	}
}

function writeSubagentAgentFile(suiteDir: string, cwd: string): void {
	const agentsDir = join(suiteDir, "agent-selection", "agents");
	const stateDir = join(suiteDir, "agent-selection", "state");
	mkdirSync(agentsDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(
		join(agentsDir, "TestWorker.md"),
		[
			"---",
			"description: Deterministic E2E test worker",
			"type: subagent",
			"---",
			"Execute requested task.",
		].join("\n"),
	);
	const cwdHash = createHash("sha256").update(cwd).digest("hex");
	writeFileSync(
		join(stateDir, `${cwdHash}.json`),
		JSON.stringify({ cwd, activeAgentId: null }),
	);
}

function writeJsonConfig(
	suiteDir: string,
	extensionDir: string,
	payload: unknown,
): void {
	const dir = join(suiteDir, extensionDir);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify(payload));
}

function createModelSpec(
	id: string,
	input: readonly ("text" | "image")[],
	baseUrl: string,
): Model<"openai-completions"> {
	return {
		api: "openai-completions",
		provider: PROVIDER_ID,
		id,
		name: `E2E ${id}`,
		baseUrl,
		reasoning: false,
		input: [...input],
		cost: {
			input: ZERO,
			output: ZERO,
			cacheRead: ZERO,
			cacheWrite: ZERO,
		},
		contextWindow: CONTEXT_WINDOW_TOKENS,
		maxTokens: MAX_OUTPUT_TOKENS,
	};
}

function writeFakeBinaries(dirs: SandboxDirectories, controlUrl: string): void {
	writeExecutable(
		join(dirs.binDir, "cmux"),
		createJsonlRecorderScript(join(dirs.stateDir, "cmux.jsonl")),
	);
	writeExecutable(
		join(dirs.binDir, "fake-sound"),
		createJsonlRecorderScript(join(dirs.stateDir, "sound.jsonl")),
	);
	writeExecutable(
		join(dirs.binDir, "pi"),
		createFakePiScript(controlUrl, dirs.cwd),
	);
}

function writeExecutable(path: string, content: string): void {
	writeFileSync(path, content);
	chmodSync(path, EXECUTABLE_FILE_MODE);
}

function createJsonlRecorderScript(logPath: string): string {
	return [
		"#!/usr/bin/env bun",
		'import { appendFileSync } from "node:fs";',
		`appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(${TWO})) + "\\n");`,
	].join("\n");
}

function createFakePiHeaderLines(
	controlUrl: string,
	fallbackCwd: string,
): string[] {
	return [
		"#!/usr/bin/env bun",
		'import { mkdirSync, writeFileSync } from "node:fs";',
		'import { dirname, join } from "node:path";',
		'import { createInterface } from "node:readline";',
		'import { env } from "node:process";',
		`const CONTROL_URL = ${JSON.stringify(controlUrl)};`,
		`const FALLBACK_CWD = ${JSON.stringify(fallbackCwd)};`,
		"const args = process.argv.slice(2);",
		"function readArg(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; }",
		'const sessionDir = readArg("--session-dir") ?? FALLBACK_CWD;',
		'const sessionId = readArg("--session-id") ?? env["PI_SUBAGENT_OWNER_SESSION_ID"] ?? "fake-pi-session";',
		'const sessionFile = readArg("--session") ?? join(sessionDir, sessionId + ".jsonl");',
		"mkdirSync(dirname(sessionFile), { recursive: true });",
		"const nowIso = new Date().toISOString();",
		"const nowMs = Date.now();",
		'const seedAssistant = { role: "assistant", content: [{ type: "text", text: "Subagent recorded findings" }], api: "openai-completions", provider: "e2e-test", model: "fake", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: nowMs };',
		"writeFileSync(sessionFile, [",
		'  JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: nowIso, cwd: FALLBACK_CWD }),',
		'  JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: nowIso, message: { role: "user", content: "subagent task", timestamp: nowMs } }),',
		'  JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: nowIso, message: seedAssistant }),',
		'].join("\\n") + "\\n");',
		'const leaseId = env["PI_SUBAGENT_RUNTIME_LEASE_ID"];',
		'if (leaseId && typeof process.send === "function") {',
		'  process.send({ kind: "subagents-ready", runtimeLeaseId: leaseId, ownerPiSessionId: sessionId, ownerSessionFile: sessionFile });',
		"}",
	];
}

function createFakePiBodyLines(): string[] {
	return [
		"let activeAbort = undefined;",
		"let promptCount = 0;",
		'process.on("SIGTERM", () => { if (activeAbort) activeAbort.abort(); process.exit(0); });',
		'process.on("SIGINT", () => { if (activeAbort) activeAbort.abort(); process.exit(0); });',
		"const rl = createInterface({ input: process.stdin });",
		'rl.on("line", async (line) => {',
		"  if (!line.trim()) return;",
		"  const cmd = JSON.parse(line);",
		'  if (cmd.type === "abort") {',
		"    if (activeAbort) activeAbort.abort();",
		'    process.stdout.write(JSON.stringify({ type: "response", command: "abort", id: cmd.id, success: true }) + "\\n");',
		"    return;",
		"  }",
		'  if (cmd.type !== "prompt") return;',
		"  promptCount += 1;",
		'  process.stdout.write(JSON.stringify({ type: "response", command: "prompt", id: cmd.id, success: true }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");',
		'  const planRes = await fetch(CONTROL_URL + "/worker-plan");',
		"  const plan = await planRes.json();",
		"  const ctrl = new AbortController();",
		"  activeAbort = ctrl;",
		"  if (plan.hangUntilAbort) {",
		'    await new Promise((resolve) => ctrl.signal.addEventListener("abort", resolve, { once: true }));',
		'    const abortedMsg = { ...seedAssistant, content: [], stopReason: "aborted", timestamp: Date.now() };',
		'    process.stdout.write(JSON.stringify({ type: "message_end", message: abortedMsg }) + "\\n");',
		'    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"    return;",
		"  }",
		"  if (plan.gateKey) {",
		"    try {",
		'      const gateRes = await fetch(CONTROL_URL + "/wait/" + encodeURIComponent(plan.gateKey), { signal: ctrl.signal });',
		"      await gateRes.text();",
		"    } catch {",
		'      const abortedMsg = { ...seedAssistant, content: [], stopReason: "aborted", timestamp: Date.now() };',
		'      process.stdout.write(JSON.stringify({ type: "message_end", message: abortedMsg }) + "\\n");',
		'      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"      return;",
		"    }",
		"  }",
		'  let text = plan.replyText ?? "Worker completed";',
		"  if (plan.councilConsensus) {",
		'    if (promptCount === 1) text = "Council initial analysis";',
		'    else if (promptCount === 2) text = "<status>AGREE</status><opinion>Agreed consensus</opinion>";',
		'    else text = "Final council synthesis";',
		"  }",
		'  const msg = { ...seedAssistant, content: plan.errorStop ? [] : [{ type: "text", text }], stopReason: plan.errorStop ? "error" : "stop", errorMessage: plan.errorStop ? (plan.replyText ?? "Worker error") : undefined, timestamp: Date.now() };',
		'  process.stdout.write(JSON.stringify({ type: "message_end", message: msg }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"});",
	];
}

function createFakePiScript(controlUrl: string, fallbackCwd: string): string {
	return [
		...createFakePiHeaderLines(controlUrl, fallbackCwd),
		...createFakePiBodyLines(),
	].join("\n");
}

function writeFakeMcpScript(scriptPath: string, controlUrl: string): void {
	const lines = [
		'import { createInterface } from "node:readline";',
		`const CONTROL_URL = ${JSON.stringify(controlUrl)};`,
		"const inFlight = new Map();",
		"const rl = createInterface({ input: process.stdin });",
		'rl.on("line", async (line) => {',
		"  if (!line.trim()) return;",
		"  const req = JSON.parse(line);",
		'  if (req.method === "notifications/cancelled") {',
		"    const reqId = req.params?.requestId;",
		"    const ctrl = inFlight.get(reqId);",
		"    if (ctrl) ctrl.abort();",
		"    return;",
		"  }",
		"  if (req.id === undefined) return;",
		'  const base = { jsonrpc: "2.0", id: req.id };',
		'  if (req.method === "initialize") {',
		'    process.stdout.write(JSON.stringify({ ...base, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } } }) + "\\n");',
		"    return;",
		"  }",
		'  if (req.method === "tools/list") {',
		"    const tools = [",
		'      { name: "slow", description: "Slow gated MCP tool", inputSchema: { type: "object", properties: { key: { type: "string" } } } },',
		'      { name: "fast", description: "Fast MCP tool", inputSchema: { type: "object", properties: { text: { type: "string" } } } },',
		'      { name: "protocol_error", description: "Failing MCP tool", inputSchema: { type: "object", properties: { key: { type: "string" } } } },',
		"    ];",
		'    process.stdout.write(JSON.stringify({ ...base, result: { tools } }) + "\\n");',
		"    return;",
		"  }",
		'  if (req.method === "tools/call") {',
		"    const toolName = req.params?.name;",
		"    const key = req.params?.arguments?.key;",
		'    if (typeof key === "string") {',
		"      const ctrl = new AbortController();",
		"      inFlight.set(req.id, ctrl);",
		"      try {",
		'        const res = await fetch(CONTROL_URL + "/wait/" + encodeURIComponent(key), { signal: ctrl.signal });',
		"        await res.text();",
		"      } catch {",
		"        inFlight.delete(req.id);",
		'        process.stdout.write(JSON.stringify({ ...base, error: { code: -32000, message: "Request cancelled" } }) + "\\n");',
		"        return;",
		"      }",
		"      inFlight.delete(req.id);",
		"    }",
		'    if (toolName === "protocol_error") {',
		'      process.stdout.write(JSON.stringify({ ...base, error: { code: -32603, message: "MCP protocol failure" } }) + "\\n");',
		"      return;",
		"    }",
		'    const text = req.params?.arguments?.text ?? ("mcp:" + toolName + ":ok");',
		'    process.stdout.write(JSON.stringify({ ...base, result: { content: [{ type: "text", text: String(text) }] } }) + "\\n");',
		"  }",
		"});",
	];
	writeFileSync(scriptPath, lines.join("\n"));
}

async function startControlAndAuxServer(): Promise<ControlAndAuxServer> {
	const gates = new Map<string, PendingGateEntry>();
	const auxQueue: AuxLlmResponseSpec[] = [];
	const workerQueue: WorkerPlanSpec[] = [];
	let auxRequests = ZERO;

	const server = createServer((req, res) => {
		const url = req.url ?? "/";
		if (url.startsWith("/wait/")) {
			const key = decodeURIComponent(url.slice("/wait/".length));
			handleGateRequest(gates, key, res);
			return;
		}
		if (url === "/worker-plan") {
			const plan = workerQueue.shift() ?? {};
			res.writeHead(HTTP_OK, { "content-type": "application/json" });
			res.end(JSON.stringify(plan));
			return;
		}
		if (url.startsWith("/v1/chat/completions")) {
			auxRequests += ONE;
			const spec = auxQueue.shift() ?? { text: "aux-ok" };
			handleAuxChatRequest({ gates, spec, req, res });
			return;
		}
		res.writeHead(HTTP_OK, { "content-type": "application/json" });
		res.end("{}");
	});
	await new Promise<void>((resolveListen) => {
		server.listen(PORT_EPHEMERAL, LOCALHOST_HOST, resolveListen);
	});
	const port = readServerPort(server);
	return buildControlServerHandle({
		server,
		port,
		gates,
		auxQueue,
		workerQueue,
		getAuxCount: () => auxRequests,
	});
}

function readServerPort(server: Server): number {
	const addr = server.address();
	if (addr === null || typeof addr === "string") {
		throw new Error("control server failed to bind an ephemeral port");
	}
	return addr.port;
}

function getOrCreateGate(
	gates: Map<string, PendingGateEntry>,
	key: string,
): PendingGateEntry {
	const existing = gates.get(key);
	if (existing !== undefined) {
		return existing;
	}
	const entry: PendingGateEntry = {
		started: createDeferred<void>(),
		abortedDeferred: createDeferred<void>(),
		response: undefined,
		aborted: false,
		released: undefined,
	};
	gates.set(key, entry);
	return entry;
}

function handleGateRequest(
	gates: Map<string, PendingGateEntry>,
	key: string,
	res: ServerResponse,
): void {
	const entry = getOrCreateGate(gates, key);
	entry.started.resolve();
	if (entry.released !== undefined) {
		res.writeHead(entry.released.status, { "content-type": "text/plain" });
		res.end(entry.released.body);
		return;
	}
	if (res.destroyed || res.writableEnded) {
		entry.aborted = true;
		entry.abortedDeferred.resolve();
		return;
	}
	let finished = false;
	res.on("close", () => {
		if (!finished && !res.writableEnded) {
			finished = true;
			entry.aborted = true;
			entry.abortedDeferred.resolve();
			entry.response = undefined;
		}
	});
	entry.response = res;
}

function handleAuxChatRequest(input: {
	readonly gates: Map<string, PendingGateEntry>;
	readonly spec: AuxLlmResponseSpec;
	readonly req: IncomingMessage;
	readonly res: ServerResponse;
}): void {
	input.req.resume();
	input.req.on("end", () => {
		if (input.spec.gateKey !== undefined) {
			waitForAuxGate(input.gates, input.spec, input.res);
			return;
		}
		writeAuxChatCompletion(input.res, input.spec);
	});
}

function waitForAuxGate(
	gates: Map<string, PendingGateEntry>,
	spec: AuxLlmResponseSpec,
	res: ServerResponse,
): void {
	const key = spec.gateKey ?? "aux";
	const entry = getOrCreateGate(gates, key);
	entry.started.resolve();
	if (entry.released !== undefined) {
		if (entry.released.status >= HTTP_BAD_REQUEST) {
			writeAuxGateError(res, entry.released.status, entry.released.body);
			return;
		}
		writeAuxChatCompletion(res, spec);
		return;
	}
	if (res.destroyed || res.writableEnded) {
		entry.aborted = true;
		entry.abortedDeferred.resolve();
		return;
	}
	const state = { finished: false };
	res.on("close", () => {
		if (!state.finished && !res.writableEnded) {
			state.finished = true;
			entry.aborted = true;
			entry.abortedDeferred.resolve();
			entry.response = undefined;
		}
	});
	entry.response = createAuxGateShimResponse({ res, spec, state });
}

function createAuxGateShimResponse(input: {
	readonly res: ServerResponse;
	readonly spec: AuxLlmResponseSpec;
	readonly state: { finished: boolean };
}): ServerResponse {
	let pendingStatus: number | undefined;
	return {
		get writableEnded(): boolean {
			return input.state.finished || input.res.writableEnded;
		},
		writeHead(statusCode: number): void {
			pendingStatus = statusCode;
		},
		end(body?: unknown): void {
			if (input.state.finished || input.res.writableEnded) {
				return;
			}
			input.state.finished = true;
			if (pendingStatus === undefined || pendingStatus >= HTTP_BAD_REQUEST) {
				const status = pendingStatus ?? HTTP_INTERNAL_ERROR;
				const message =
					typeof body === "string" && body.length > ZERO
						? body
						: "aux gate aborted";
				writeAuxGateError(input.res, status, message);
				return;
			}
			writeAuxChatCompletion(input.res, input.spec);
		},
	} as unknown as ServerResponse;
}

function writeAuxGateError(
	res: ServerResponse,
	status: number,
	message: string,
): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: { message } }));
}

function writeAuxChatCompletion(
	res: ServerResponse,
	spec: AuxLlmResponseSpec,
): void {
	if (spec.errorStatus !== undefined) {
		res.writeHead(spec.errorStatus, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "aux simulated error" } }));
		return;
	}
	res.writeHead(HTTP_OK, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
	});
	const chunkBase = {
		id: "aux-chunk",
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / MILLIS_PER_SECOND),
		model: TEXT_MODEL_ID,
	};
	res.write(
		`data: ${JSON.stringify({
			...chunkBase,
			choices: [
				{
					index: ZERO,
					delta: { role: "assistant", content: spec.text ?? "aux-ok" },
					finish_reason: null,
				},
			],
		})}\n\n`,
	);
	res.write(
		`data: ${JSON.stringify({
			...chunkBase,
			choices: [{ index: ZERO, delta: {}, finish_reason: "stop" }],
		})}\n\n`,
	);
	res.end("data: [DONE]\n\n");
}

function buildControlServerHandle(input: {
	readonly server: Server;
	readonly port: number;
	readonly gates: Map<string, PendingGateEntry>;
	readonly auxQueue: AuxLlmResponseSpec[];
	readonly workerQueue: WorkerPlanSpec[];
	readonly getAuxCount: () => number;
}): ControlAndAuxServer {
	const origin = `http://${LOCALHOST_HOST}:${input.port}`;
	return {
		baseUrl: `${origin}/v1`,
		controlUrl: origin,
		waitForGateStarted(
			key: string,
			timeoutMs = DEFAULT_WAIT_MS,
		): Promise<void> {
			const entry = getOrCreateGate(input.gates, key);
			return raceTimeout(
				entry.started.promise,
				timeoutMs,
				`Gate "${key}" did not start within ${timeoutMs}ms`,
			);
		},
		waitForGateAborted(
			key: string,
			timeoutMs = DEFAULT_WAIT_MS,
		): Promise<void> {
			const entry = getOrCreateGate(input.gates, key);
			if (entry.aborted) {
				return Promise.resolve();
			}
			return raceTimeout(
				entry.abortedDeferred.promise,
				timeoutMs,
				`Gate "${key}" was not aborted within ${timeoutMs}ms`,
			);
		},
		releaseGate(key: string, body = "ok", status = HTTP_OK): void {
			const entry = getOrCreateGate(input.gates, key);
			entry.released = { body, status };
			if (entry.response !== undefined && !entry.response.writableEnded) {
				entry.response.writeHead(status, { "content-type": "text/plain" });
				entry.response.end(body);
				entry.response = undefined;
			}
		},
		wasGateAborted(key: string): boolean {
			return input.gates.get(key)?.aborted ?? false;
		},
		enqueueAuxLlm(spec: AuxLlmResponseSpec): void {
			input.auxQueue.push(spec);
		},
		enqueueWorkerPlan(spec: WorkerPlanSpec): void {
			input.workerQueue.push(spec);
		},
		auxRequestCount: input.getAuxCount,
		abortAllGates(): void {
			for (const entry of input.gates.values()) {
				if (entry.response !== undefined && !entry.response.writableEnded) {
					entry.response.writeHead(HTTP_INTERNAL_ERROR);
					entry.response.end("aborted");
					entry.response = undefined;
				}
			}
		},
		close(): Promise<void> {
			for (const entry of input.gates.values()) {
				if (entry.response !== undefined && !entry.response.writableEnded) {
					entry.response.end();
					entry.response = undefined;
				}
			}
			input.server.closeAllConnections();
			return new Promise<void>((resolveClose) => {
				input.server.close(() => resolveClose());
			});
		},
	};
}

function createFakeUIState(): FakeUIState {
	const terminalHandlers = new Set<TerminalInputHandler>();
	const statuses = new Map<string, string | undefined>();
	const widgetEntries = new Map<string, WidgetEntry>();
	const widgets = new Map<string, readonly string[]>();
	const notifications: { readonly message: string; readonly type: string }[] =
		[];
	const stubTheme = createStubTheme();
	const stubTui = createStubTui();

	return {
		terminalHandlers,
		statuses,
		widgets,
		notifications,
		pressTerminalKey(data: string): boolean {
			for (const handler of terminalHandlers) {
				const result = handler(data);
				if (result?.consume === true) {
					return true;
				}
			}
			return false;
		},
		refreshWidget(key: string): readonly string[] | undefined {
			const entry = widgetEntries.get(key);
			if (entry === undefined) {
				return undefined;
			}
			if (entry.factory !== undefined) {
				const component = entry.factory(stubTui, stubTheme);
				const lines = component.render(DEFAULT_WIDGET_WIDTH);
				entry.lines = lines;
				widgets.set(key, lines);
				return lines;
			}
			return entry.lines;
		},
		createUIContext(): ExtensionUIContext {
			return buildUIContextObject({
				terminalHandlers,
				statuses,
				widgetEntries,
				widgets,
				notifications,
				stubTheme,
				stubTui,
			});
		},
	};
}

function buildUIContextObject(input: {
	readonly terminalHandlers: Set<TerminalInputHandler>;
	readonly statuses: Map<string, string | undefined>;
	readonly widgetEntries: Map<string, WidgetEntry>;
	readonly widgets: Map<string, readonly string[]>;
	readonly notifications: {
		readonly message: string;
		readonly type: string;
	}[];
	readonly stubTheme: Theme;
	readonly stubTui: TUI;
}): ExtensionUIContext {
	return {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify(message: string, type = "info"): void {
			input.notifications.push({ message, type });
		},
		onTerminalInput(handler: TerminalInputHandler): () => void {
			input.terminalHandlers.add(handler);
			return () => {
				input.terminalHandlers.delete(handler);
			};
		},
		setStatus(key: string, text: string | undefined): void {
			input.statuses.set(key, text);
		},
		setWorkingMessage(): void {},
		setWorkingVisible(): void {},
		setWorkingIndicator(): void {},
		setHiddenThinkingLabel(): void {},
		setWidget(
			key: string,
			content:
				| string[]
				| ((
						tui: TUI,
						theme: Theme,
				  ) => Component & {
						dispose?(): void;
				  })
				| undefined,
		): void {
			applyWidgetUpdate(input, key, content);
		},
		setFooter(): void {},
		setHeader(): void {},
		setTitle(): void {},
		custom: async () => undefined as never,
		pasteToEditor(): void {},
		setEditorText(): void {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider(): void {},
		setEditorComponent(): void {},
		getEditorComponent: () => undefined,
		theme: input.stubTheme,
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: true }),
		getToolsExpanded: () => false,
		setToolsExpanded(): void {},
	};
}

function applyWidgetUpdate(
	input: {
		readonly widgetEntries: Map<string, WidgetEntry>;
		readonly widgets: Map<string, readonly string[]>;
		readonly stubTheme: Theme;
		readonly stubTui: TUI;
	},
	key: string,
	content:
		| string[]
		| ((
				tui: TUI,
				theme: Theme,
		  ) => Component & {
				dispose?(): void;
		  })
		| undefined,
): void {
	if (content === undefined) {
		input.widgetEntries.delete(key);
		input.widgets.delete(key);
		return;
	}
	if (typeof content === "function") {
		const component = content(input.stubTui, input.stubTheme);
		const lines = component.render(DEFAULT_WIDGET_WIDTH);
		input.widgetEntries.set(key, { lines, factory: content });
		input.widgets.set(key, lines);
		return;
	}
	input.widgetEntries.set(key, { lines: content, factory: undefined });
	input.widgets.set(key, content);
}

function createStubTheme(): Theme {
	return new Proxy(
		{},
		{
			get(_target, prop): unknown {
				if (prop === "fg" || prop === "bg") {
					return (_color: unknown, text: string) => text;
				}
				return (text: string) => text;
			},
		},
	) as unknown as Theme;
}

function createStubTui(): TUI {
	return { requestRender(): void {} } as unknown as TUI;
}

async function startHarnessSession(
	sandbox: BackgroundE2ESandbox,
	options: BackgroundE2ESandboxOptions,
): Promise<BackgroundE2EHarness> {
	const eventBus = createEventBus();
	const settingsManager = SettingsManager.inMemory({
		...(options.defaultTools === undefined
			? {}
			: { defaultTools: [...options.defaultTools] }),
		compaction: {
			enabled: false,
			reserveTokens: COMPACTION_RESERVE_TOKENS,
			keepRecentTokens: COMPACTION_KEEP_RECENT_TOKENS,
		},
		retry: { enabled: false },
	});
	const sessionManager = SessionManager.inMemory(sandbox.cwd);
	if (options.seedCompactionHistory) {
		seedCompactionEntries(sessionManager);
	}
	const model = createModelSpec(
		TEXT_MODEL_ID,
		["text"],
		sandbox.controlServer.baseUrl,
	);
	const helperFactory = createInlineHarnessExtension(options);
	const loader = new DefaultResourceLoader({
		cwd: sandbox.cwd,
		agentDir: sandbox.agentDir,
		settingsManager,
		eventBus,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [DEFAULT_PI_PACKAGE_DIR],
		extensionFactories:
			options.extensionFactory === undefined
				? [helperFactory]
				: [helperFactory, options.extensionFactory],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: sandbox.cwd,
		agentDir: sandbox.agentDir,
		model,
		thinkingLevel: "off",
		settingsManager,
		sessionManager,
		resourceLoader: loader,
		...(options.tools === undefined ? {} : { tools: [...options.tools] }),
		...(options.excludeTools === undefined
			? {}
			: { excludeTools: [...options.excludeTools] }),
	});
	return bindAndWrapHarness({
		sandbox,
		session,
		sessionManager,
		eventBus,
		model,
		options,
	});
}

function createInlineHarnessExtension(
	options: BackgroundE2ESandboxOptions,
): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		if (options.onBeforeCompact !== undefined) {
			const onBeforeCompact = options.onBeforeCompact;
			pi.on("session_before_compact", async (event, ctx) => {
				const decision = await onBeforeCompact({
					event,
					branchEntries: ctx.sessionManager.getBranch(),
				});
				if (decision === undefined) {
					return undefined;
				}
				if (decision.cancel) {
					return { cancel: true };
				}
				const firstEntry = event.branchEntries[ZERO];
				const compaction: CompactionResult = {
					summary: decision.summary ?? "Compacted E2E history",
					firstKeptEntryId: firstEntry?.id ?? "",
					tokensBefore: event.preparation.tokensBefore,
				};
				return { compaction };
			});
		}
	};
}

function seedCompactionEntries(sessionManager: SessionManager): void {
	const now = Date.now();
	const seedUser: UserMessage = {
		role: "user",
		content: [
			{
				type: "text",
				text: `seed-user ${"history ".repeat(SEED_REPEAT_COUNT)}`,
			},
		],
		timestamp: now - TWO,
	};
	const seedAssistant: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "text",
				text: `seed-assistant ${"context ".repeat(SEED_REPEAT_COUNT)}`,
			},
		],
		api: "openai-completions",
		provider: PROVIDER_ID,
		model: TEXT_MODEL_ID,
		usage: {
			input: SEED_INPUT_TOKENS,
			output: SEED_OUTPUT_TOKENS,
			cacheRead: ZERO,
			cacheWrite: ZERO,
			totalTokens: SEED_INPUT_TOKENS + SEED_OUTPUT_TOKENS,
			cost: {
				input: ZERO,
				output: ZERO,
				cacheRead: ZERO,
				cacheWrite: ZERO,
				total: ZERO,
			},
		},
		stopReason: "stop",
		timestamp: now - ONE,
	};
	sessionManager.appendMessage(seedUser);
	sessionManager.appendMessage(seedAssistant);
}

async function bindAndWrapHarness(input: {
	readonly sandbox: BackgroundE2ESandbox;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly eventBus: EventBus;
	readonly model: Model<"openai-completions">;
	readonly options: BackgroundE2ESandboxOptions;
}): Promise<BackgroundE2EHarness> {
	const ui = createFakeUIState();
	const events: AgentSessionEvent[] = [];
	const extensionErrors: ExtensionError[] = [];
	const histories: (readonly AgentMessage[])[] = [];
	let streamCallCount = ZERO;
	const settledListeners = new Set<() => void>();

	const scriptedStream: StreamFn = (_model, context, streamOptions) => {
		if (streamOptions?.signal?.aborted === true) {
			const stream = createAssistantMessageEventStream();
			stream.push({
				type: "error",
				reason: "aborted",
				error: assistantTextMessage(input.model, "Aborted", "aborted"),
			});
			stream.end();
			return stream;
		}
		const callIndex = streamCallCount;
		streamCallCount += ONE;
		histories.push([...context.messages]);
		const toolNames = input.session.getActiveToolNames();
		const stream = createAssistantMessageEventStream();
		queueMicrotask(async () => {
			try {
				const reply = await input.options.onStreamCall({
					callIndex,
					messages: context.messages,
					toolNames,
					signal: streamOptions?.signal,
					model: input.model,
					controlUrl: input.sandbox.controlServer.controlUrl,
					imagePath: input.sandbox.imagePath,
				});
				const reason = reply.stopReason === "toolUse" ? "toolUse" : "stop";
				stream.push({ type: "start", partial: reply });
				stream.push({ type: "done", reason, message: reply });
			} catch (error) {
				const errText = error instanceof Error ? error.message : String(error);
				const failed = assistantTextMessage(input.model, errText, "error");
				stream.push({ type: "error", reason: "error", error: failed });
			} finally {
				stream.end();
			}
		});
		return stream;
	};
	(
		input.session as unknown as { agent: { streamFunction: StreamFn } }
	).agent.streamFunction = scriptedStream;

	input.session.subscribe((event) => {
		events.push(event);
		for (const listener of settledListeners) {
			listener();
		}
	});
	const bindMode = input.options.uiMode ?? "tui";
	await input.session.bindExtensions({
		...(bindMode !== "print" ? { uiContext: ui.createUIContext() } : {}),
		mode: bindMode,
		onError: (err) => {
			extensionErrors.push(err);
		},
	});
	return createHarnessMethods({
		...input,
		ui,
		events,
		extensionErrors,
		settledListeners,
		getStreamCalls: () => streamCallCount,
		getHistories: () => histories,
	});
}

interface HarnessMethodsInput {
	readonly sandbox: BackgroundE2ESandbox;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly eventBus: EventBus;
	readonly model: Model<"openai-completions">;
	readonly ui: FakeUIState;
	readonly events: AgentSessionEvent[];
	readonly extensionErrors: ExtensionError[];
	readonly settledListeners: Set<() => void>;
	readonly getStreamCalls: () => number;
	readonly getHistories: () => readonly (readonly AgentMessage[])[];
}

function createEventWaiter(input: HarnessMethodsInput) {
	return (
		predicate: (event: AgentSessionEvent) => boolean,
		timeoutMs = DEFAULT_WAIT_MS,
	): Promise<AgentSessionEvent> => {
		const matched = input.events.find(predicate);
		if (matched !== undefined) {
			return Promise.resolve(matched);
		}
		return raceTimeout(
			new Promise<AgentSessionEvent>((resolveEvent) => {
				const check = (): void => {
					const found = input.events.find(predicate);
					if (found !== undefined) {
						input.settledListeners.delete(check);
						resolveEvent(found);
					}
				};
				input.settledListeners.add(check);
			}),
			timeoutMs,
			`Timed out waiting for session event after ${timeoutMs}ms`,
		);
	};
}

function createSettledWaiter(input: HarnessMethodsInput) {
	const countSettled = (): number =>
		input.events.filter((event) => event.type === "agent_settled").length;
	return (targetCount: number, timeoutMs = DEFAULT_WAIT_MS): Promise<void> => {
		if (countSettled() >= targetCount) {
			return Promise.resolve();
		}
		return raceTimeout(
			new Promise<void>((resolveCount) => {
				const check = (): void => {
					if (countSettled() >= targetCount) {
						input.settledListeners.delete(check);
						resolveCount();
					}
				};
				input.settledListeners.add(check);
			}),
			timeoutMs,
			`Timed out waiting for ${targetCount} agent_settled events after ${timeoutMs}ms`,
		);
	};
}

async function shutdownHarness(input: HarnessMethodsInput): Promise<void> {
	input.sandbox.controlServer.abortAllGates();
	try {
		await input.session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
	} finally {
		input.session.dispose();
		await input.sandbox.disposeTempOnly();
	}
}

function createHarnessMethods(
	input: HarnessMethodsInput,
): BackgroundE2EHarness {
	const waitForEvent = createEventWaiter(input);
	const waitForSettledCount = createSettledWaiter(input);
	return {
		sandbox: input.sandbox,
		session: input.session,
		sessionManager: input.sessionManager,
		eventBus: input.eventBus,
		events: input.events,
		extensionErrors: input.extensionErrors,
		ui: input.ui,
		model: input.model,
		streamCalls: input.getStreamCalls,
		streamHistories: input.getHistories,
		recordedCmuxCalls: () =>
			readJsonlLog(join(input.sandbox.stateDir, "cmux.jsonl")),
		recordedSoundCalls: () =>
			readJsonlLog(join(input.sandbox.stateDir, "sound.jsonl")),
		promptAndWait(text: string, promptOptions?: PromptOptions): Promise<void> {
			return this.promptWithTimeout(text, DEFAULT_WAIT_MS, promptOptions);
		},
		promptWithTimeout(
			text: string,
			timeoutMs: number,
			promptOptions?: PromptOptions,
		): Promise<void> {
			return raceTimeout(
				input.session.prompt(text, promptOptions),
				timeoutMs,
				`session.prompt timed out after ${timeoutMs}ms`,
			);
		},
		waitForEvent,
		waitForSettledCount,
		waitForActiveToolNames: (names, timeoutMs = DEFAULT_WAIT_MS) =>
			pollCondition(
				() => {
					const active = new Set(input.session.getActiveToolNames());
					return names.every((name) => active.has(name));
				},
				timeoutMs,
				`Tools [${names.join(", ")}] did not become active within ${timeoutMs}ms`,
			),
		waitForStatusWidget: (predicate, timeoutMs = DEFAULT_WAIT_MS) =>
			pollCondition(
				() => {
					const lines =
						input.ui.refreshWidget("session-status-panel") ??
						input.ui.widgets.get("session-status-panel") ??
						[];
					return predicate(lines);
				},
				timeoutMs,
				`Status widget did not satisfy predicate within ${timeoutMs}ms`,
			),
		waitForSoundCalls: (minCount, timeoutMs = DEFAULT_WAIT_MS) =>
			pollCondition(
				() =>
					readJsonlLog(join(input.sandbox.stateDir, "sound.jsonl")).length >=
					minCount,
				timeoutMs,
				`Expected at least ${minCount} completion-sound calls within ${timeoutMs}ms`,
			),
		shutdownAndDispose: () => shutdownHarness(input),
	};
}

function readJsonlLog(filePath: string): readonly (readonly string[])[] {
	if (!existsSync(filePath)) {
		return [];
	}
	const content = readFileSync(filePath, "utf8").trim();
	if (content.length === ZERO) {
		return [];
	}
	return content
		.split("\n")
		.filter((line) => line.length > ZERO)
		.map((line) => JSON.parse(line) as string[]);
}

export function pollCondition(
	predicate: () => boolean,
	timeoutMs: number,
	message: string,
): Promise<void> {
	try {
		if (predicate()) {
			return Promise.resolve();
		}
	} catch (error: unknown) {
		return Promise.reject(
			error instanceof Error ? error : new Error(String(error)),
		);
	}
	const deadline = Date.now() + timeoutMs;
	const pollIntervalMs = HEX_RADIX;
	return new Promise<void>((resolvePoll, rejectPoll) => {
		const timer = setInterval(() => {
			try {
				if (predicate()) {
					clearInterval(timer);
					resolvePoll();
					return;
				}
			} catch (error: unknown) {
				clearInterval(timer);
				rejectPoll(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			if (Date.now() >= deadline) {
				clearInterval(timer);
				rejectPoll(new Error(message));
			}
		}, pollIntervalMs);
	});
}

function raceTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	return new Promise<T>((resolveRace, rejectRace) => {
		const timer = setTimeout(() => {
			rejectRace(new Error(message));
		}, timeoutMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolveRace(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				rejectRace(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

function zeroUsage(): AssistantMessage["usage"] {
	return {
		input: ZERO,
		output: ZERO,
		cacheRead: ZERO,
		cacheWrite: ZERO,
		totalTokens: ZERO,
		cost: {
			input: ZERO,
			output: ZERO,
			cacheRead: ZERO,
			cacheWrite: ZERO,
			total: ZERO,
		},
	};
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.flatMap((part) => {
			if (
				typeof part === "object" &&
				part !== null &&
				(part as { readonly type?: unknown }).type === "text" &&
				typeof (part as { readonly text?: unknown }).text === "string"
			) {
				return [(part as { readonly text: string }).text];
			}
			return [];
		})
		.join("\n");
}

export function extractBackgroundResultMessages(
	session: AgentSession,
): readonly {
	readonly customType: string;
	readonly content: string;
	readonly details?: Readonly<Record<string, unknown>>;
}[] {
	return session.messages.flatMap((message) => {
		const candidate = message as {
			readonly role?: string;
			readonly customType?: string;
			readonly content?: unknown;
			readonly details?: Readonly<Record<string, unknown>>;
		};
		if (
			candidate.role === "custom" &&
			candidate.customType === "background-task-result"
		) {
			return [
				{
					customType: candidate.customType,
					content: extractMessageText(candidate.content),
					...(candidate.details === undefined
						? {}
						: { details: candidate.details }),
				},
			];
		}
		return [];
	});
}

export function extractSubagentFeedbackMessages(
	session: AgentSession,
): readonly {
	readonly customType: string;
	readonly details?: Readonly<Record<string, unknown>>;
}[] {
	return session.messages.flatMap((message) => {
		const candidate = message as {
			readonly role?: string;
			readonly customType?: string;
			readonly details?: Readonly<Record<string, unknown>>;
		};
		if (
			candidate.role === "custom" &&
			candidate.customType === "subagents-feedback"
		) {
			return [
				{
					customType: candidate.customType,
					...(candidate.details === undefined
						? {}
						: { details: candidate.details }),
				},
			];
		}
		return [];
	});
}

export const SLICE_HELPER_INDEX = SLICE_START_AFTER_PREFIX;
