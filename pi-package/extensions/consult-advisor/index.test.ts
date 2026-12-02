import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
} from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import { CHILD_AGENT_PROCESS_ENV } from "../../shared/child-agent-environment.ts";
import consultAdvisor from "./index.ts";
import { renderConsultAdvisorCall } from "./rendering.ts";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const AGENT_SUITE_DIR_ENV = "PI_AGENT_SUITE_DIR";

const temporaryDirectories: string[] = [];
const originalAgentDir = process.env[AGENT_DIR_ENV];
const originalAgentSuiteDir = process.env[AGENT_SUITE_DIR_ENV];

interface AdvisorCompletionCall {
	readonly model: Model<Api>;
	readonly context: Context;
	readonly options: SimpleStreamOptions | undefined;
}

/** Creates a model fixture that can be resolved by provider and model ID. */
function createModel(provider: string, id: string): Model<Api> {
	return {
		provider,
		id,
		api: "fake-api",
		baseUrl: "https://example.test",
		reasoning: true,
		name: `${provider}/${id}`,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_192,
	};
}

/** Creates fake advisor completion and records every request sent by consult-advisor. */
function createCompletionFake(text = "Advisor answer"): {
	readonly calls: AdvisorCompletionCall[];
	readonly completeSimple: <TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: SimpleStreamOptions,
	) => Promise<AssistantMessage>;
} {
	const calls: AdvisorCompletionCall[] = [];
	return {
		calls,
		async completeSimple<TApi extends Api>(
			model: Model<TApi>,
			context: Context,
			options?: SimpleStreamOptions,
		): Promise<AssistantMessage> {
			calls.push({
				model: model as Model<Api>,
				context,
				options,
			});
			return {
				role: "assistant",
				content: [{ type: "text", text }],
				api: model.api,
				provider: model.provider,
				model: model.id,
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
		},
	};
}

/** Creates the smallest ExtensionAPI fake that registers and executes the advisor tool. */
function createExtensionApiFake(): ExtensionAPI & {
	readonly tools: ToolDefinition[];
} {
	const tools: ToolDefinition[] = [];
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	return {
		tools,
		on(eventName: string, handler: (...args: unknown[]) => unknown) {
			handlers.set(eventName, handler);
		},
		registerTool(definition: ToolDefinition) {
			const idx = tools.findIndex((t) => t.name === definition.name);
			if (idx >= 0) {
				tools[idx] = definition;
			} else {
				tools.push(definition);
			}
		},
		registerFlag(): void {},
		getFlag(): undefined {
			return undefined;
		},
		getActiveTools(): string[] {
			return [];
		},
		setActiveTools(): void {},
		getThinkingLevel(): string {
			return "medium";
		},
		setThinkingLevel(): void {},
		appendEntry(): void {},
		events: {
			emit(): void {},
			on(): () => void {
				return () => {};
			},
		},
	} as unknown as ExtensionAPI & { readonly tools: ToolDefinition[] };
}

/** Creates the smallest tool context with an isolated model registry and empty session. */
function createToolContext(
	models: readonly Model<Api>[],
): ExtensionToolContext {
	return {
		tools: [],
		async executeTool() {
			throw new Error("Unexpected nested tool call");
		},
		cwd: "/tmp/project",
		hasUI: true,
		mode: "tui",
		model: models[0],
		modelRegistry: {
			find(provider: string, modelId: string): Model<Api> | undefined {
				return models.find(
					(model) => model.provider === provider && model.id === modelId,
				);
			},
			async getApiKeyAndHeaders() {
				return { ok: true, apiKey: "advisor-api-key" };
			},
		},
		sessionManager: {
			getBranch(): unknown[] {
				return [];
			},
		},
	} as unknown as ExtensionToolContext;
}

/** Returns the single registered advisor tool. */
function getAdvisorTool(
	pi: ExtensionAPI & { readonly tools: ToolDefinition[] },
): ToolDefinition {
	const tool = pi.tools.find(
		(candidate) => candidate.name === "consult_advisor",
	);
	if (tool === undefined) {
		throw new Error("expected consult_advisor tool");
	}
	return tool;
}

afterEach(async () => {
	for (const directory of temporaryDirectories.splice(0)) {
		await rm(directory, { recursive: true, force: true });
	}
	if (originalAgentDir === undefined) {
		delete process.env[AGENT_DIR_ENV];
	} else {
		process.env[AGENT_DIR_ENV] = originalAgentDir;
	}
	if (originalAgentSuiteDir === undefined) {
		delete process.env[AGENT_SUITE_DIR_ENV];
	} else {
		process.env[AGENT_SUITE_DIR_ENV] = originalAgentSuiteDir;
	}
});

/** Creates an isolated agent directory with an optional suite config file. */
async function withIsolatedAgentDir<T>(
	action: (agentDir: string) => Promise<T>,
): Promise<T> {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-consult-advisor-"));
	temporaryDirectories.push(agentDir);
	process.env[AGENT_DIR_ENV] = agentDir;
	delete process.env[AGENT_SUITE_DIR_ENV];
	return action(agentDir);
}

/** Writes a suite-owned config file under the isolated agent directory. */
async function writeSuiteConfig(
	agentDir: string,
	extensionDir: string,
	config: unknown,
): Promise<void> {
	const configDir = join(agentDir, "agent-suite", extensionDir);
	await mkdir(configDir, { recursive: true });
	await writeFile(join(configDir, "config.json"), JSON.stringify(config));
}

test("applies alias default thinking when config model has no explicit thinking", async () => {
	// Purpose: consult_advisor must use the alias default thinking instead of the current session thinking level.
	// Input and expected output: config model alias without thinking resolves to the alias default reasoning.
	// Edge case: the alias carries both the model and the default thinking level.
	// Dependencies: isolated model-alias config, fake model layer, and fake ExtensionAPI tool registration.
	await withIsolatedAgentDir(async (agentDir) => {
		const model = createModel("openai-codex", "gpt-5.6-luna");
		await writeSuiteConfig(agentDir, "model-aliases", {
			codex_extractor: {
				id: "openai-codex/gpt-5.6-luna",
				thinking: "low",
			},
		});
		await writeSuiteConfig(agentDir, "consult-advisor", {
			model: { id: "codex_extractor" },
		});
		const completion = createCompletionFake();
		const pi = createExtensionApiFake();
		consultAdvisor(pi, { completeSimple: completion.completeSimple });

		const result = await getAdvisorTool(pi).execute(
			"call-1",
			{ question: "Check the fix" },
			undefined,
			undefined,
			createToolContext([model]),
		);

		expect(completion.calls).toHaveLength(1);
		expect(completion.calls[0]?.model).toBe(model);
		expect(completion.calls[0]?.options?.reasoning).toBe("low");
		expect(result).toMatchObject({
			content: [{ type: "text", text: "Advisor answer" }],
		});
	});
});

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
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

function createBackgroundPiHost(): {
	readonly pi: ExtensionAPI;
	readonly tools: ToolDefinition[];
	readonly sentMessages: SentMessageRecord[];
	readonly emitBeforeAgentStart: (options: {
		readonly contextFiles?: readonly {
			readonly path: string;
			readonly content: string;
		}[];
	}) => void;
	readonly emitRpcSessionStart: () => Promise<void>;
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
		tools,
		on(
			eventName: string,
			handler: (event: unknown, ctx?: unknown) => unknown,
		): void {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
		},
		registerTool(definition: ToolDefinition): void {
			const idx = tools.findIndex((t) => t.name === definition.name);
			if (idx >= 0) {
				tools[idx] = definition;
			} else {
				tools.push(definition);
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
			return tools.map((t) => t.name);
		},
		setActiveTools(): void {},
		getThinkingLevel(): string {
			return thinkingLevel;
		},
		setThinkingLevel(): void {},
		appendEntry(): void {},
	} as unknown as ExtensionAPI;

	return {
		pi,
		tools,
		sentMessages,
		emitBeforeAgentStart(options) {
			for (const handler of handlers.get("before_agent_start") ?? []) {
				Promise.resolve(
					handler(
						{
							systemPrompt: "",
							systemPromptOptions: {
								contextFiles: options.contextFiles ?? [],
								sections: {},
							},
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
		setThinkingLevel(level: string) {
			thinkingLevel = level;
		},
	};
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

describe("consult-advisor background integration", () => {
	test("backgrounds immediately on background=true without echoing placeholder text", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai-codex", "gpt-5.6-luna");
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});
			const host = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			const baseCompletion = createCompletionFake("Deep advisor guidance");
			consultAdvisor(host.pi, {
				completeSimple: async (m, c, o) => {
					await gate.promise;
					return baseCompletion.completeSimple(m, c, o);
				},
			});

			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			const question = `Should we split ${"this part of ".repeat(8)}the module?`;
			const immediate = await tool.execute(
				"adv-bg-1",
				{ question, background: true },
				undefined,
				undefined,
				createToolContext([model]),
			);

			const immediateText = immediate.content
				.map((p) => (p.type === "text" ? p.text : ""))
				.join("\n");
			expect(immediateText).toContain("moved to background");
			expect(immediateText).not.toContain("Consulting advisor...");
			expect(host.sentMessages).toHaveLength(0);

			gate.resolve();
			await flushMicrotasks();

			expect(host.sentMessages).toHaveLength(1);
			const callback = host.sentMessages[0];
			expect(callback?.message.customType).toBe(
				BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			);
			expect(callback?.message.details?.status).toBe("completed");
			expect(callback?.message.details?.toolName).toBe("consult_advisor");
			expect(callback?.message.details?.label).toBe(question);
			expect(callback?.message.content).toContain("Deep advisor guidance");
		});
	});

	test("emits initial partial onUpdate, transitions on wait_seconds, and detaches caller signal", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai-codex", "gpt-5.6-luna");
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});
			const host = createBackgroundPiHost();
			const coordinator = getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			let observedSignal: AbortSignal | undefined;
			const baseCompletion = createCompletionFake("Wait timeout answer");

			consultAdvisor(host.pi, {
				completeSimple: async (m, c, o) => {
					observedSignal = o?.signal;
					await gate.promise;
					return baseCompletion.completeSimple(m, c, o);
				},
			});

			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			const callerController = new AbortController();
			const updates: AgentToolResult<unknown>[] = [];

			const result = await tool.execute(
				"adv-wait-1",
				{ question: "Check timeout transition", wait_seconds: 0.02 },
				callerController.signal,
				(partial) => updates.push(partial),
				createToolContext([model]),
			);

			expect(updates.length).toBeGreaterThanOrEqual(1);
			expect(
				updates[0]?.content
					.map((p) => (p.type === "text" ? p.text : ""))
					.join(""),
			).toContain("Consulting advisor...");
			const bgText = result.content
				.map((p) => (p.type === "text" ? p.text : ""))
				.join("\n");
			expect(bgText).toContain("moved to background");
			expect(bgText).not.toContain("Consulting advisor...");

			callerController.abort();
			expect(observedSignal?.aborted).toBe(false);
			expect(coordinator.getActiveBackgroundCount()).toBe(1);

			gate.resolve();
			await flushMicrotasks();

			expect(host.sentMessages).toHaveLength(1);
			expect(host.sentMessages[0]?.message.details?.status).toBe("completed");
			expect(host.sentMessages[0]?.message.content).toContain(
				"Wait timeout answer",
			);
		});
	});

	test("settles HTTP/model error in background with status=failed", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai-codex", "gpt-5.6-luna");
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});
			const host = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);

			consultAdvisor(host.pi, {
				completeSimple: async () => {
					throw new Error("HTTP 500 internal error");
				},
			});

			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			await tool.execute(
				"adv-fail-1",
				{ question: "Trigger error", background: true },
				undefined,
				undefined,
				createToolContext([model]),
			);
			await flushMicrotasks();

			expect(host.sentMessages).toHaveLength(1);
			expect(host.sentMessages[0]?.message.details?.status).toBe("failed");
			expect(host.sentMessages[0]?.message.details?.error).toContain(
				"HTTP 500",
			);
		});
	});

	test("aborts backgrounded advisor call on aborted agent_end and suppresses callback", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai-codex", "gpt-5.6-luna");
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});
			const host = createBackgroundPiHost();
			const coordinator = getOrCreateBackgroundTaskCoordinator(host.pi);
			let abortedSeen = false;

			consultAdvisor(host.pi, {
				completeSimple: async (_m, _c, o) =>
					new Promise((_, reject) => {
						o?.signal?.addEventListener(
							"abort",
							() => {
								abortedSeen = true;
								reject(new Error("aborted"));
							},
							{ once: true },
						);
					}),
			});

			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			await tool.execute(
				"adv-abort-1",
				{ question: "Abort test", background: true },
				undefined,
				undefined,
				createToolContext([model]),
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
			expect(host.sentMessages).toHaveLength(0);
		});
	});

	test("rejects negative wait_seconds, bypasses in child process, and snapshots state", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai-codex", "gpt-5.6-luna");
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});

			// Child process bypass check
			const childHost = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(childHost.pi);
			const childCompletion = createCompletionFake("sync child advice");
			consultAdvisor(childHost.pi, {
				completeSimple: childCompletion.completeSimple,
				env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
			});
			const childTool = getAdvisorTool(
				childHost.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			const childProps = (
				childTool.parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(childProps["background"]).toBeUndefined();
			expect(childProps["wait_seconds"]).toBeUndefined();
			await expect(
				childTool.execute(
					"adv-bad-wait",
					{ question: "Q", wait_seconds: -2 },
					undefined,
					undefined,
					createToolContext([model]),
				),
			).rejects.toThrow("Invalid wait_seconds");
			const syncRes = await childTool.execute(
				"adv-child",
				{ question: "Q", background: true },
				undefined,
				undefined,
				createToolContext([model]),
			);
			expect(syncRes.content).toEqual([
				{ type: "text", text: "sync child advice" },
			]);
			expect(childHost.sentMessages).toHaveLength(0);

			// Snapshot check
			const boundedModel = {
				...model,
				contextWindow: 10_000,
			};
			const host = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			const completion = createCompletionFake("snapshot advice");
			consultAdvisor(host.pi, {
				completeSimple: async (m, c, o) => {
					await gate.promise;
					return completion.completeSimple(m, c, o);
				},
			});
			host.emitBeforeAgentStart({
				contextFiles: [{ path: "AGENTS.md", content: "brief-snap" }],
			});
			host.setThinkingLevel("high");

			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			await tool.execute(
				"adv-snap",
				{ question: "Snapshot check", background: true },
				undefined,
				undefined,
				createToolContext([boundedModel]),
			);

			// Mutate state after backgrounding; oversized mutated contextFiles would overflow 10_000 tokens if re-read.
			host.emitBeforeAgentStart({
				contextFiles: [{ path: "AGENTS.md", content: "x".repeat(100_000) }],
			});
			host.setThinkingLevel("off");
			gate.resolve();
			await flushMicrotasks();

			expect(completion.calls).toHaveLength(1);
			expect(completion.calls[0]?.options?.reasoning).toBe("high");
			expect(
				(
					host.sentMessages[0]?.message.details as {
						readonly status?: string;
					}
				)?.status,
			).toBe("completed");
		});
	});

	test("renders null-safe call header, badges, and partial output without a shortcut hint", async () => {
		await withIsolatedAgentDir(async () => {
			const host = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			consultAdvisor(host.pi);
			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
			const theme = createTheme();

			expect(() =>
				renderConsultAdvisorCall(null as never, theme, undefined),
			).not.toThrow();
			expect(() =>
				renderConsultAdvisorCall(undefined as never, theme, {}),
			).not.toThrow();

			const bgBadge = renderConsultAdvisorCall(
				{ question: "Check", background: true } as never,
				theme,
				{ expanded: false },
			)
				.render(120)
				.join("\n");
			expect(bgBadge).toContain("[background]");

			const waitBadge = renderConsultAdvisorCall(
				{ question: "Check", wait_seconds: 15 } as never,
				theme,
				{ expanded: false },
			)
				.render(120)
				.join("\n");
			expect(waitBadge).toContain("(wait 15s)");

			const collapsedPartial = tool
				.renderResult?.(
					{
						content: [{ type: "text", text: "Consulting advisor..." }],
						details: undefined,
					},
					{ expanded: false, isPartial: true },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(collapsedPartial).not.toContain("press ctrl+b for background");

			const expandedPartial = tool
				.renderResult?.(
					{
						content: [{ type: "text", text: "Consulting advisor..." }],
						details: undefined,
					},
					{ expanded: true, isPartial: true },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(expandedPartial).not.toContain("press ctrl+b for background");

			const completedRender = tool
				.renderResult?.(
					{
						content: [{ type: "text", text: "Done" }],
						details: undefined,
					},
					{ expanded: false, isPartial: false },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(completedRender).not.toContain("press ctrl+b for background");
		});
	});

	test("rejects with AbortError on foreground abort while non-abort failures still return isError: true", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			const model = createModel("openai-codex", "gpt-5.6-luna");
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});
			const host = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);

			let mode: "abort-midflight" | "http-error" = "abort-midflight";
			consultAdvisor(host.pi, {
				completeSimple: async (_m, _c, o) => {
					if (mode === "http-error") {
						throw new Error("HTTP 502 Bad Gateway");
					}
					return new Promise((_, reject) => {
						o?.signal?.addEventListener(
							"abort",
							() => {
								reject(
									o.signal?.reason ??
										new DOMException("aborted by user", "AbortError"),
								);
							},
							{ once: true },
						);
					});
				},
			});

			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);

			// 1. Mid-flight foreground abort rejects with AbortError.
			const abortController = new AbortController();
			const pending = tool.execute(
				"adv-fg-abort-1",
				{ question: "Foreground abort" },
				abortController.signal,
				undefined,
				createToolContext([model]),
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			abortController.abort(new DOMException("aborted by user", "AbortError"));

			let caught: unknown;
			try {
				await pending;
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).name).toBe("AbortError");

			// 2. Pre-aborted signal rejects before calling completeSimple.
			const preAborted = new AbortController();
			preAborted.abort(new DOMException("pre-aborted", "AbortError"));
			await expect(
				tool.execute(
					"adv-fg-abort-2",
					{ question: "Pre-aborted" },
					preAborted.signal,
					undefined,
					createToolContext([model]),
				),
			).rejects.toMatchObject({ name: "AbortError" });

			// 3. Non-abort failure still returns isError: true cleanly.
			mode = "http-error";
			const errorResult = await tool.execute(
				"adv-fg-error-1",
				{ question: "Non-abort error" },
				undefined,
				undefined,
				createToolContext([model]),
			);
			expect(errorResult.isError).toBe(true);
			expect(
				errorResult.content
					.map((part) => (part.type === "text" ? part.text : ""))
					.join("\n"),
			).toContain("HTTP 502 Bad Gateway");
		});
	});

	test("omits background and wait_seconds from the RPC tool schema even when RPC has UI", async () => {
		await withIsolatedAgentDir(async (agentDir) => {
			await writeSuiteConfig(agentDir, "consult-advisor", {
				retry: { maxRetries: 0 },
			});
			const host = createBackgroundPiHost();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			consultAdvisor(host.pi, {
				completeSimple: createCompletionFake("ok").completeSimple,
			});
			await host.emitRpcSessionStart();
			const tool = getAdvisorTool(
				host.pi as ExtensionAPI & { readonly tools: ToolDefinition[] },
			);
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
