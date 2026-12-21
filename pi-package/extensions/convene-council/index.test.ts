import { describe, expect, test } from "bun:test";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	withIsolatedAgentDir,
	writeEnabledConfig,
} from "../../../test/extensions/convene-council/support/environment.ts";
import {
	createCompletionQueue,
	createContext,
} from "../../../test/extensions/convene-council/support/fakes.ts";
import { createModel } from "../../../test/extensions/convene-council/support/models.ts";
import {
	finalAnswer,
	initialOpinion,
	participantResponse,
} from "../../../test/extensions/convene-council/support/responses.ts";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
} from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import {
	CHILD_AGENT_PROCESS_ENV,
	COUNCIL_TOOL_ALLOWLIST_ENV,
} from "../../shared/child-agent-environment.ts";
import conveneCouncil from "./index.ts";
import {
	COUNCIL_PROGRESS_DETAILS_TYPE,
	type CouncilRunDetails,
} from "./progress.ts";
import { renderConveneCouncilCall } from "./rendering.ts";
import type { ParticipantRunnerFactory } from "./types.ts";

interface SentMessageRecord {
	readonly message: {
		readonly customType?: string;
		readonly content?: string;
		readonly details?: BackgroundTaskResultDetails;
	};
	readonly options: unknown;
}

function createTheme(): Theme {
	return {
		bold: (value: string) => value,
		fg: (_name: string, value: string) => value,
	} as unknown as Theme;
}

function createTestPiHost(): {
	readonly pi: ExtensionAPI;
	readonly tools: ToolDefinition[];
	readonly sentMessages: SentMessageRecord[];
	readonly emitBeforeAgentStart: (
		contextFiles: readonly {
			readonly path: string;
			readonly content: string;
		}[],
	) => void;
	readonly emitRpcSessionStart: () => Promise<void>;
	readonly emitResourcesDiscover: (ctx: unknown) => Promise<void>;
	readonly emitSessionShutdown: () => Promise<void>;
	readonly hasHandler: (eventName: string) => boolean;
	readonly setThinkingLevel: (level: string) => void;
} {
	const events = createEventBus();
	const tools: ToolDefinition[] = [];
	const sentMessages: SentMessageRecord[] = [];
	const handlers = new Map<
		string,
		Array<(event: unknown, ctx?: unknown) => unknown>
	>();
	let thinkingLevel = "medium";

	const pi = {
		events,
		on(
			eventName: string,
			handler: (event: unknown, ctx?: unknown) => unknown,
		): void {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
		},
		registerTool(tool: ToolDefinition): void {
			const idx = tools.findIndex((t) => t.name === tool.name);
			if (idx >= 0) {
				tools[idx] = tool;
			} else {
				tools.push(tool);
			}
		},
		sendMessage(
			message: SentMessageRecord["message"],
			options?: unknown,
		): void {
			sentMessages.push({ message, options });
		},
		getAllTools(): ToolDefinition[] {
			return [...tools];
		},
		getActiveTools(): string[] {
			return tools.map((tool) => tool.name);
		},
		setActiveTools(): void {},
		getThinkingLevel(): string {
			return thinkingLevel;
		},
	} as unknown as ExtensionAPI;

	return {
		pi,
		tools,
		sentMessages,
		emitBeforeAgentStart(contextFiles) {
			for (const handler of handlers.get("before_agent_start") ?? []) {
				Promise.resolve(
					handler(
						{
							systemPrompt: "",
							systemPromptOptions: { contextFiles, sections: {} },
						},
						{ cwd: "/tmp/project", sessionManager: { getBranch: () => [] } },
					),
				).catch(() => {});
			}
		},
		async emitRpcSessionStart() {
			for (const handler of handlers.get("session_start") ?? []) {
				await handler(
					{ type: "session_start", reason: "startup" },
					{
						hasUI: true,
						mode: "rpc",
						cwd: "/tmp/project",
					},
				);
			}
		},
		async emitResourcesDiscover(ctx: unknown) {
			for (const handler of handlers.get("resources_discover") ?? []) {
				await handler({ type: "resources_discover", reason: "startup" }, ctx);
			}
		},
		async emitSessionShutdown() {
			for (const handler of handlers.get("session_shutdown") ?? []) {
				await handler({ type: "session_shutdown" }, {});
			}
		},
		hasHandler(eventName: string) {
			return (handlers.get(eventName)?.length ?? 0) > 0;
		},
		setThinkingLevel(level: string) {
			thinkingLevel = level;
		},
	};
}

function getCouncilTool(tools: readonly ToolDefinition[]): ToolDefinition {
	const tool = tools.find((candidate) => candidate.name === "convene_council");
	if (tool === undefined) {
		throw new Error("expected convene_council tool");
	}
	return tool;
}

function registerReadTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "read",
		label: "Read",
		description: "read file",
		parameters: {} as never,
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: undefined };
		},
	});
}

function createCouncilModels(): readonly Model<Api>[] {
	return [
		createModel("provider-a", "model-a"),
		createModel("provider-b", "model-b"),
	];
}

function createDeferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
	readonly reject: (reason?: unknown) => void;
} {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 20; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

describe("convene-council background integration", () => {
	test.each([
		{ encoded: '["read"]', allowsRead: true },
		{ encoded: "{", allowsRead: false },
		{ encoded: '"read"', allowsRead: false },
		{ encoded: '["read", 1]', allowsRead: false },
	])("publishes the child policy before disabled registration ($encoded)", async ({
		encoded,
		allowsRead,
	}) => {
		// Disabled councils still enforce the child ceiling during extension loading.
		await withIsolatedAgentDir(async () => {
			// Arrange.
			const { pi, tools } = createTestPiHost();
			const unavailable = () => {
				throw new Error("active tools unavailable during load");
			};
			pi.getActiveTools = unavailable;
			pi.setActiveTools = unavailable;
			// Act.
			conveneCouncil(pi, { env: { [COUNCIL_TOOL_ALLOWLIST_ENV]: encoded } });
			// Assert.
			expect(tools).toHaveLength(0);
			const policy = getAgentRuntimeComposition(pi);
			expect(policy.isToolAllowed("read")).toBe(allowsRead);
			expect(policy.isToolAllowed("write")).toBe(false);
		});
	});

	// Only native MCP participants wait before Turn 1, and shutdown cancels that wait.
	test.each([
		"connection",
		"shutdown",
	])("completes the child MCP discovery wait after %s", async (event) => {
		await withIsolatedAgentDir(async () => {
			// Arrange.
			const localHost = createTestPiHost();
			conveneCouncil(localHost.pi, {
				env: { [COUNCIL_TOOL_ALLOWLIST_ENV]: JSON.stringify(["read", "grep"]) },
			});
			expect(localHost.hasHandler("resources_discover")).toBe(false);

			const mcpHost = createTestPiHost();
			const connected = createDeferred<void>();
			let allTools = [{ name: "read" }, { name: "codemode" }] as ReturnType<
				ExtensionAPI["getAllTools"]
			>;
			mcpHost.pi.getAllTools = () => allTools;
			mcpHost.pi.getCommands = () =>
				[{ sourceInfo: { path: "builtin:mcp" } }] as ReturnType<
					ExtensionAPI["getCommands"]
				>;
			mcpHost.pi.getMcpServers = () => [];
			mcpHost.pi.getPendingNamespaces = () => [
				{
					namespace: { name: "mcp__docs" },
					ready: connected.promise,
				},
			];
			conveneCouncil(mcpHost.pi, {
				env: {
					[COUNCIL_TOOL_ALLOWLIST_ENV]: JSON.stringify([
						"read",
						"codemode",
						"mcp__docs__search",
					]),
				},
			});
			expect(mcpHost.hasHandler("resources_discover")).toBe(true);

			// Act.
			let settled = false;
			const discoverPromise = mcpHost
				.emitResourcesDiscover({
					cwd: "/tmp/project",
					isProjectTrusted: () => false,
				})
				.then(() => {
					settled = true;
				});
			try {
				await flushMicrotasks();
				expect(settled).toBe(false);
				if (event === "shutdown") {
					await mcpHost.emitSessionShutdown();
				} else {
					allTools = [
						...allTools,
						{
							name: "mcp__docs__search",
							exposure: "codemode",
							namespace: { name: "mcp__docs" },
						} as ReturnType<ExtensionAPI["getAllTools"]>[number],
					];
					connected.resolve();
				}

				// Assert: either event releases discovery without a failure or a timeout.
				await Promise.race([discoverPromise, flushMicrotasks()]);
				expect(settled).toBe(true);
			} finally {
				connected.resolve();
			}
		});
	});

	test.each([
		false,
		true,
	])("refreshes native tools and freezes local tools (background=%s)", async (background) => {
		// Both dispatch paths replace withdrawn MCP tools without changing local tools.
		await withIsolatedAgentDir(async (agentDir) => {
			// Arrange.
			await writeEnabledConfig(agentDir, { tools: ["grep", "mcp__*"] });
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const ctx = createContext(createCouncilModels());
			const connected = createDeferred<void>();
			const observedPending = createDeferred<void>();
			const callback = createDeferred<void>();
			host.pi.sendMessage = () => callback.resolve();
			const snapshot = [
				{ name: "read" },
				{ name: "grep" },
				{ name: "mcp__old__echo" },
			] as ReturnType<ExtensionAPI["getAllTools"]>;
			let live = [
				{ name: "mcp__old__echo", exposure: "hidden" },
				{ name: "write" },
			] as ReturnType<ExtensionAPI["getAllTools"]>;
			let firstRead = true;
			host.pi.getAllTools = () => {
				if (firstRead) {
					firstRead = false;
					return snapshot;
				}
				return live;
			};
			host.pi.getCommands = () =>
				[{ sourceInfo: { path: "builtin:mcp" } }] as ReturnType<
					ExtensionAPI["getCommands"]
				>;
			host.pi.getMcpServers = () => [];
			host.pi.getPendingNamespaces = () => {
				observedPending.resolve();
				return [{ namespace: { name: "mcp__new" }, ready: connected.promise }];
			};
			const queue = createCompletionQueue([
				initialOpinion("A"),
				initialOpinion("B"),
				participantResponse("AGREE", "A"),
				participantResponse("AGREE", "B"),
				finalAnswer("done"),
			]);
			conveneCouncil(host.pi, {
				createParticipantRunner: queue.createParticipantRunner,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
			});
			// Act.
			const execution = getCouncilTool(host.tools).execute(
				"refresh",
				{ question: "Test", background },
				undefined,
				undefined,
				ctx as never,
			);
			const finished = Promise.resolve(execution).then(() =>
				background ? callback.promise : undefined,
			);
			const waited = await Promise.race([
				observedPending.promise.then(() => true),
				finished.then(
					() => false,
					() => false,
				),
			]);
			const callsWhileConnecting = queue.calls.length;
			live = [
				...live,
				{ name: "mcp__new__echo", exposure: "direct" },
			] as typeof live;
			connected.resolve();
			await finished;
			// Assert.
			expect(waited).toBe(true);
			expect(callsWhileConnecting).toBe(0);
			expect(queue.calls[0]?.context.tools?.map(({ name }) => name)).toEqual([
				"read",
				"grep",
				"mcp__new__echo",
			]);
		});
	});

	test("registers optional background and wait_seconds without minimum constraint", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			conveneCouncil(host.pi);
			const tool = getCouncilTool(host.tools);
			const schema = tool.parameters as unknown as {
				readonly additionalProperties: boolean;
				readonly properties: Record<
					string,
					{ readonly type?: string; readonly minimum?: number }
				>;
				readonly required: readonly string[];
			};

			expect(schema.additionalProperties).toBe(false);
			expect(schema.required).toEqual(["question"]);
			expect(Object.keys(schema.properties)).toEqual([
				"question",
				"background",
				"wait_seconds",
			]);
			expect(schema.properties["background"]?.type).toBe("boolean");
			expect(schema.properties["wait_seconds"]?.type).toBe("number");
			expect(schema.properties["wait_seconds"]?.minimum).toBeUndefined();
		});
	});

	test("backgrounds immediately on background=true and delivers completed callback", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			const queue = createCompletionQueue([
				initialOpinion("A1"),
				initialOpinion("B1"),
				participantResponse("AGREE", "A2"),
				participantResponse("AGREE", "B2"),
				finalAnswer("council final synthesis"),
			]);
			const runnerFactory: ParticipantRunnerFactory = async (options) => {
				const base = await queue.createParticipantRunner(options);
				return {
					async prompt(task, signal) {
						await gate.promise;
						return base.prompt(task, signal);
					},
					dispose: () => base.dispose(),
				};
			};

			conveneCouncil(host.pi, {
				createParticipantRunner: runnerFactory,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
			});
			registerReadTool(host.pi);
			const tool = getCouncilTool(host.tools);
			const ctx = createContext(createCouncilModels());

			const question = `Should we adopt option X for ${"the next phase of ".repeat(4)}the project?`;
			const immediate = await tool.execute(
				"call-bg-1",
				{ question, background: true },
				undefined,
				undefined,
				ctx as never,
			);

			expect(immediate.details).toBeUndefined();
			expect(
				immediate.content
					.map((p) => (p.type === "text" ? p.text : ""))
					.join(""),
			).toContain("moved to background");
			expect(host.sentMessages).toHaveLength(0);

			const renderedStart = tool
				.renderResult?.(
					immediate,
					{ expanded: false, isPartial: false },
					createTheme(),
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(renderedStart?.replace(/\s+/g, " ")).toContain(
				"moved to background",
			);

			gate.resolve();
			await flushMicrotasks();

			expect(host.sentMessages).toHaveLength(1);
			const callback = host.sentMessages[0];
			expect(callback?.message.customType).toBe(
				BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			);
			expect(callback?.message.details?.status).toBe("completed");
			expect(callback?.message.details?.toolName).toBe("convene_council");
			expect(callback?.message.details?.label).toBe(question);
			expect(callback?.message.content).toContain("council final synthesis");
		});
	});

	test("transitions foreground council to background on wait_seconds and detaches caller signal", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			const coordinator = getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			const observedSignals: Array<AbortSignal | undefined> = [];
			const queue = createCompletionQueue([
				initialOpinion("A1"),
				initialOpinion("B1"),
				participantResponse("AGREE", "A2"),
				participantResponse("AGREE", "B2"),
				finalAnswer("timeout settled answer"),
			]);
			const runnerFactory: ParticipantRunnerFactory = async (options) => {
				const base = await queue.createParticipantRunner(options);
				return {
					async prompt(task, signal) {
						observedSignals.push(signal);
						await gate.promise;
						return base.prompt(task, signal);
					},
					dispose: () => base.dispose(),
				};
			};

			conveneCouncil(host.pi, {
				createParticipantRunner: runnerFactory,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
			});
			registerReadTool(host.pi);
			const tool = getCouncilTool(host.tools);
			const ctx = createContext(createCouncilModels());
			const callerController = new AbortController();
			const updates: AgentToolResult<unknown>[] = [];

			const result = await tool.execute(
				"call-bg-timeout",
				{ question: "Compare designs", wait_seconds: 0.02 },
				callerController.signal,
				(partial) => updates.push(partial),
				ctx as never,
			);

			expect(result.details).toBeUndefined();
			expect(updates.length).toBeGreaterThan(0);
			expect((updates[0]?.details as CouncilRunDetails | undefined)?.type).toBe(
				COUNCIL_PROGRESS_DETAILS_TYPE,
			);

			callerController.abort();
			expect(observedSignals.every((s) => s?.aborted === false)).toBe(true);
			expect(coordinator.getActiveBackgroundCount()).toBe(1);

			gate.resolve();
			await flushMicrotasks();

			expect(host.sentMessages).toHaveLength(1);
			expect(host.sentMessages[0]?.message.details?.status).toBe("completed");
			expect(host.sentMessages[0]?.message.content).toContain(
				"timeout settled answer",
			);
		});
	});

	test("reports mid-loop failure with status=failed in background callback", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const queue = createCompletionQueue([new Error("model crashed")]);

			conveneCouncil(host.pi, {
				createParticipantRunner: queue.createParticipantRunner,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
			});
			registerReadTool(host.pi);
			const tool = getCouncilTool(host.tools);
			const ctx = createContext(createCouncilModels());

			await tool.execute(
				"call-bg-fail",
				{ question: "Fail gracefully", background: true },
				undefined,
				undefined,
				ctx as never,
			);
			await flushMicrotasks();

			expect(host.sentMessages).toHaveLength(1);
			expect(host.sentMessages[0]?.message.details?.status).toBe("failed");
			expect(host.sentMessages[0]?.message.details?.error).toContain(
				"model crashed",
			);
		});
	});

	test("aborts backgrounded task and disposes runners on aborted agent_end", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			const coordinator = getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			let disposedCount = 0;
			let abortedSeen = false;
			const runnerFactory: ParticipantRunnerFactory = async () => ({
				async prompt(_task, signal) {
					return new Promise((_, reject) => {
						signal?.addEventListener(
							"abort",
							() => {
								abortedSeen = true;
								reject(new Error("aborted"));
							},
							{ once: true },
						);
						gate.promise.catch(() => {});
					});
				},
				async dispose() {
					disposedCount += 1;
				},
			});

			conveneCouncil(host.pi, {
				createParticipantRunner: runnerFactory,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
			});
			registerReadTool(host.pi);
			const tool = getCouncilTool(host.tools);
			const ctx = createContext(createCouncilModels());

			await tool.execute(
				"call-bg-abort",
				{ question: "Abort me", background: true },
				undefined,
				undefined,
				ctx as never,
			);
			await flushMicrotasks();

			coordinator.handleAgentEnd(
				{
					type: "agent_end",
					messages: [{ role: "assistant", stopReason: "aborted" } as never],
				},
				{ signal: undefined } as unknown as ExtensionContext,
			);
			await flushMicrotasks();

			expect(abortedSeen).toBe(true);
			expect(disposedCount).toBe(2);
			expect(host.sentMessages).toHaveLength(0);
		});
	});

	test("rejects negative wait_seconds and bypasses background in child process", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const queue = createCompletionQueue([
				initialOpinion("A1"),
				initialOpinion("B1"),
				participantResponse("AGREE", "A2"),
				participantResponse("AGREE", "B2"),
				finalAnswer("sync child answer"),
			]);

			conveneCouncil(host.pi, {
				createParticipantRunner: queue.createParticipantRunner,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
				env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
			});
			registerReadTool(host.pi);
			const tool = getCouncilTool(host.tools);
			const childProps = (
				tool.parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(childProps["background"]).toBeUndefined();
			expect(childProps["wait_seconds"]).toBeUndefined();
			const ctx = createContext(createCouncilModels());

			await expect(
				tool.execute(
					"call-invalid-wait",
					{ question: "Q", wait_seconds: -1 },
					undefined,
					undefined,
					ctx as never,
				),
			).rejects.toThrow("Invalid wait_seconds");

			const syncResult = await tool.execute(
				"call-child-sync",
				{ question: "Q", background: true },
				undefined,
				undefined,
				ctx as never,
			);
			expect(syncResult.content).toEqual([
				{ type: "text", text: "sync child answer" },
			]);
			expect(host.sentMessages).toHaveLength(0);
		});
	});

	test("snapshots contextFiles and thinkingLevel at execute entry", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {
				llm1: { model: { id: "provider-a/model-a" } },
				llm2: { model: { id: "provider-b/model-b" } },
			});
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			const queue = createCompletionQueue([
				initialOpinion("A1"),
				initialOpinion("B1"),
				participantResponse("AGREE", "A2"),
				participantResponse("AGREE", "B2"),
				finalAnswer("snapshot ok"),
			]);
			const capturedThinking: Array<string | undefined> = [];
			const runnerFactory: ParticipantRunnerFactory = async (options) => {
				capturedThinking.push(options.runtime.thinking);
				const base = await queue.createParticipantRunner(options);
				return {
					async prompt(task, signal) {
						await gate.promise;
						return base.prompt(task, signal);
					},
					dispose: () => base.dispose(),
				};
			};

			conveneCouncil(host.pi, {
				createParticipantRunner: runnerFactory,
				resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
			});
			registerReadTool(host.pi);
			host.emitBeforeAgentStart([
				{ path: "AGENTS.md", content: "initial-rules" },
			]);
			host.setThinkingLevel("high");

			const tool = getCouncilTool(host.tools);
			const ctx = createContext(createCouncilModels());

			await tool.execute(
				"call-snapshot",
				{ question: "Snapshot test", background: true },
				undefined,
				undefined,
				ctx as never,
			);

			// Mutate host state right after execute() returns
			host.emitBeforeAgentStart([{ path: "AGENTS.md", content: "mutated" }]);
			host.setThinkingLevel("off");
			gate.resolve();
			await flushMicrotasks();

			expect(capturedThinking).toEqual(["high", "high"]);
			expect(queue.calls[0]?.context.systemPrompt).toContain("initial-rules");
			expect(queue.calls[0]?.context.systemPrompt).not.toContain("mutated");
		});
	});

	test("renders null-safe call header, badges, and partial output without a shortcut hint", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {});
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			conveneCouncil(host.pi);
			const tool = getCouncilTool(host.tools);
			const theme = createTheme();

			expect(() =>
				renderConveneCouncilCall(null as never, theme, undefined as never),
			).not.toThrow();
			expect(() =>
				renderConveneCouncilCall(undefined as never, theme, {} as never),
			).not.toThrow();

			const bgBadgeLines = renderConveneCouncilCall(
				{ question: "Analyze", background: true } as never,
				theme,
				{ expanded: false } as never,
			).render(120);
			expect(bgBadgeLines.join("\n")).toContain("[background]");

			const waitBadgeLines = renderConveneCouncilCall(
				{ question: "Analyze", wait_seconds: 12 } as never,
				theme,
				{ expanded: false } as never,
			).render(120);
			expect(waitBadgeLines.join("\n")).toContain("(wait 12s)");

			const partialDetails: CouncilRunDetails = {
				type: COUNCIL_PROGRESS_DETAILS_TYPE,
				runId: "run-hint",
				question: "Analyze",
				status: "running",
				phase: "preparing context",
				elapsedMs: 100,
				iteration: 0,
				iterationLimit: 3,
				participants: [],
				events: [],
				omittedEventCount: 0,
			};
			const collapsedPartial = tool
				.renderResult?.(
					{ content: [{ type: "text", text: "" }], details: partialDetails },
					{ expanded: false, isPartial: true },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(collapsedPartial).not.toContain("press ctrl+b for background");

			const expandedPartial = tool
				.renderResult?.(
					{ content: [{ type: "text", text: "" }], details: partialDetails },
					{ expanded: true, isPartial: true },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(expandedPartial).not.toContain("press ctrl+b for background");

			const nonPartial = tool
				.renderResult?.(
					{ content: [{ type: "text", text: "done" }], details: undefined },
					{ expanded: false, isPartial: false },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(nonPartial).not.toContain("press ctrl+b for background");
		});
	});

	test("omits background and wait_seconds from the RPC tool schema even when RPC has UI", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {});
			const host = createTestPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			conveneCouncil(host.pi);
			await host.emitRpcSessionStart();
			const tool = getCouncilTool(host.tools);
			const props = (
				tool.parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(props["background"]).toBeUndefined();
			expect(props["wait_seconds"]).toBeUndefined();
		});
	});
});
