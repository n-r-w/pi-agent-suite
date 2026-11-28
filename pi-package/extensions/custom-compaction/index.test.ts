import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type Context,
	getCurrentTools,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import customCompaction from "./index";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const AGENT_SUITE_DIR_ENV = "PI_AGENT_SUITE_DIR";
const AUXILIARY_SESSION_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const completeSimpleMock = mock();

mock.module("@earendil-works/pi-ai/compat", () => ({
	completeSimple: completeSimpleMock,
}));

interface RegisteredHandler {
	readonly eventName: string;
	readonly handler: unknown;
}

interface Notification {
	readonly message: string;
	readonly type: string | undefined;
}

interface RegisteredEntryRenderer {
	readonly customType: string;
	readonly renderer: unknown;
}

interface ExtensionApiFake extends ExtensionAPI {
	readonly handlers: RegisteredHandler[];
	readonly entryRenderers: RegisteredEntryRenderer[];
	readonly appendEntryCalls: Array<{ customType: string; data: unknown }>;
	readonly usageEventSources: unknown[];
}

interface TestModel extends Model<Api> {
	readonly provider: string;
	readonly id: string;
	readonly api: string;
}

interface SessionFake {
	readonly ctx: Record<string, unknown>;
	readonly notifications: Notification[];
	readonly requestedModels: Model<Api>[];
}

interface PromptFiles {
	readonly systemPromptFile: string;
	readonly historyPromptFile: string;
	readonly updatePromptFile: string;
	readonly fileCandidatesPromptFile: string;
	readonly reductionSystemPromptFile: string;
	readonly reductionPromptFile: string;
}

/** Runs one test with isolated extension configuration. */
async function withIsolatedAgentDir<T>(
	action: (agentDir: string) => Promise<T>,
): Promise<T> {
	const previousAgentDir = process.env[AGENT_DIR_ENV];
	const previousSuiteDir = process.env[AGENT_SUITE_DIR_ENV];
	const agentDir = await mkdtemp(join(tmpdir(), "pi-custom-compaction-"));
	process.env[AGENT_DIR_ENV] = agentDir;
	delete process.env[AGENT_SUITE_DIR_ENV];
	try {
		return await action(agentDir);
	} finally {
		restoreEnv(AGENT_DIR_ENV, previousAgentDir);
		restoreEnv(AGENT_SUITE_DIR_ENV, previousSuiteDir);
		await rm(agentDir, { recursive: true, force: true });
	}
}

/** Restores one environment variable after an isolated test. */
function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		return;
	}
	process.env[key] = value;
}

/** Creates a fake model with bounded context metadata. */
function createModel(
	provider = "current",
	id = "model",
	contextWindow = 100_000,
): TestModel {
	return {
		provider,
		id,
		api: "fake-api",
		baseUrl: "https://example.test",
		reasoning: true,
		name: `${provider}/${id}`,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 8_192,
	};
}

/** Creates the ExtensionAPI fake used to capture lifecycle registration and costs. */
function createExtensionApiFake(thinkingLevel = "high"): ExtensionApiFake {
	const handlers: RegisteredHandler[] = [];
	const entryRenderers: RegisteredEntryRenderer[] = [];
	const appendEntryCalls: Array<{ customType: string; data: unknown }> = [];
	const usageEventSources: unknown[] = [];
	return {
		handlers,
		entryRenderers,
		appendEntryCalls,
		usageEventSources,
		events: {
			on(): () => void {
				return () => {};
			},
			emit(_channel: string, payload?: { readonly source?: unknown }): void {
				if (payload?.source !== undefined) {
					usageEventSources.push(payload.source);
				}
			},
		},
		on(eventName: string, handler: unknown): void {
			handlers.push({ eventName, handler });
		},
		appendEntry(customType: string, data: unknown): void {
			appendEntryCalls.push({ customType, data });
		},
		registerEntryRenderer(customType: string, renderer: unknown): void {
			entryRenderers.push({ customType, renderer });
		},
		getThinkingLevel(): string {
			return thinkingLevel;
		},
		getActiveTools(): string[] {
			return [];
		},
		getAllTools(): never[] {
			return [];
		},
	} as unknown as ExtensionApiFake;
}

/** Creates the Pi context fake used by the custom compaction shell. */
function createSessionFake(options?: {
	readonly currentModel?: Model<Api> | undefined;
	readonly configuredModel?: Model<Api>;
	readonly hasUI?: boolean;
	readonly authFailure?: string;
	readonly onNotify?: (notification: Notification) => void;
}): SessionFake {
	const notifications: Notification[] = [];
	const requestedModels: Model<Api>[] = [];
	const currentModel =
		"currentModel" in (options ?? {}) ? options?.currentModel : createModel();
	const configuredModel = options?.configuredModel;
	return {
		ctx: {
			cwd: "/tmp/project",
			...(options?.hasUI === undefined ? {} : { hasUI: options.hasUI }),
			ui: {
				notify(message: string, type: string | undefined): void {
					const notification = { message, type };
					notifications.push(notification);
					options?.onNotify?.(notification);
				},
			},
			model: currentModel,
			modelRegistry: {
				find(provider: string, modelId: string): Model<Api> | undefined {
					return configuredModel?.provider === provider &&
						configuredModel.id === modelId
						? configuredModel
						: undefined;
				},
				async getApiKeyAndHeaders(model: Model<Api>) {
					requestedModels.push(model);
					return options?.authFailure === undefined
						? {
								ok: true as const,
								apiKey: `key-${model.provider}-${model.id}`,
								headers: { "x-test-model": model.id },
							}
						: { ok: false as const, error: options.authFailure };
				},
			},
			getSystemPrompt(): string {
				return "main system prompt";
			},
			sessionManager: {
				buildSessionProjection: () => ({ messages: [] }),
			},
		},
		notifications,
		requestedModels,
	};
}

/** Returns a branch entry containing one agent message. */
function messageEntry(
	id: string,
	parentId: string | null,
	message: unknown,
): Record<string, unknown> {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message,
	};
}

/** Creates a compaction event whose discarded range contains one large tool result. */
function createProjectionCompactionEvent(
	signal = new AbortController().signal,
): Record<string, unknown> {
	const user = {
		role: "user",
		content: "inspect the large result",
		timestamp: 1,
	};
	const assistant = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "large-call",
				name: "bash",
				arguments: { command: "large-output" },
			},
		],
		provider: "current",
		model: "model",
		api: "fake-api",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	};
	const toolResult = {
		role: "toolResult",
		toolCallId: "large-call",
		toolName: "bash",
		content: [
			{
				type: "text",
				text: `${"large raw output ".repeat(400)}RAW_RESULT_TAIL`,
			},
		],
		isError: false,
		timestamp: 3,
	};
	const retained = { role: "user", content: "retained task", timestamp: 4 };
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [user, assistant, toolResult],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 20_000,
			fileOps: {
				read: new Set<string>(),
				written: new Set<string>(),
				edited: new Set<string>(),
			},
			settings: {
				enabled: true,
				reserveTokens: 1_000,
				keepRecentTokens: 2_000,
			},
		},
		branchEntries: [
			messageEntry("entry-user", null, user),
			messageEntry("entry-assistant", "entry-user", assistant),
			messageEntry("entry-result", "entry-assistant", toolResult),
			messageEntry("entry-keep", "entry-result", retained),
		],
		reason: "threshold",
		willRetry: false,
		signal,
	};
}

/** Creates a compaction event with a large replaceable prefix and fixed suffix. */
function createCompactionEvent(
	signal = new AbortController().signal,
	fileOps: {
		readonly read: Set<string>;
		readonly written: Set<string>;
		readonly edited: Set<string>;
	} = {
		read: new Set(["a.ts"]),
		written: new Set(["b.ts"]),
		edited: new Set<string>(),
	},
	includeSystemUpdates = false,
): Record<string, unknown> {
	const oldUser = {
		role: "user",
		content: "old question ".repeat(500),
		timestamp: 1,
	};
	const oldAssistant = {
		role: "assistant",
		content: [{ type: "text", text: "old answer" }],
		timestamp: 2,
	};
	const turnPrefix = { role: "user", content: "split turn", timestamp: 3 };
	const retained = { role: "user", content: "retained task", timestamp: 4 };
	const systemMessage = (timestamp: number) => ({
		role: "system",
		content: "Primary system state.",
		timestamp,
	});
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: includeSystemUpdates
				? [oldUser]
				: [oldUser, oldAssistant],
			turnPrefixMessages: [turnPrefix],
			isSplitTurn: true,
			tokensBefore: 1_234,
			previousSummary: "previous summary",
			fileOps,
			settings: {
				enabled: true,
				reserveTokens: 1_000,
				keepRecentTokens: 2_000,
			},
		},
		branchEntries: !includeSystemUpdates
			? [
					messageEntry("entry-old-user", null, oldUser),
					messageEntry("entry-old-assistant", "entry-old-user", oldAssistant),
					messageEntry("entry-prefix", "entry-old-assistant", turnPrefix),
					messageEntry("entry-keep", "entry-prefix", retained),
				]
			: [
					messageEntry("entry-old-user", null, oldUser),
					messageEntry("entry-main-system", "entry-old-user", systemMessage(2)),
					messageEntry(
						"entry-old-assistant",
						"entry-main-system",
						oldAssistant,
					),
					messageEntry("entry-prefix", "entry-old-assistant", turnPrefix),
					messageEntry("entry-keep", "entry-prefix", systemMessage(4)),
					messageEntry("entry-retained", "entry-keep", retained),
					{
						type: "context_edit",
						id: "edit-omit-old-assistant",
						parentId: "entry-retained",
						timestamp: "t",
						targetId: "entry-old-assistant",
						replacement: null,
					},
					{
						type: "context_edit",
						id: "edit-retained",
						parentId: "edit-omit-old-assistant",
						timestamp: "t",
						targetId: "entry-retained",
						replacement: { content: "edited retained task" },
					},
				],
		reason: "threshold",
		willRetry: false,
		signal,
	};
}

/** Returns the registered compaction handler. */
function getCompactionHandler(
	pi: ExtensionApiFake,
): (event: unknown, ctx: unknown) => Promise<unknown> | unknown {
	const handler = pi.handlers.find(
		(entry) => entry.eventName === "session_before_compact",
	)?.handler;
	if (typeof handler !== "function") {
		throw new Error("expected session_before_compact handler");
	}
	return handler as (
		event: unknown,
		ctx: unknown,
	) => Promise<unknown> | unknown;
}

/** Renders one persisted outcome through the registered entry renderer. */
function renderOutcomeEntry(pi: ExtensionApiFake, data: unknown): string {
	const renderer = pi.entryRenderers.find(
		(entry) => entry.customType === "custom-compaction-outcome",
	)?.renderer;
	if (typeof renderer !== "function") {
		throw new Error("expected custom-compaction outcome renderer");
	}
	const component: unknown = renderer(
		{ customType: "custom-compaction-outcome", data },
		{ expanded: false },
		{ fg: (_color: string, text: string) => text },
	);
	if (
		typeof component !== "object" ||
		component === null ||
		!("render" in component) ||
		typeof component.render !== "function"
	) {
		throw new Error("expected renderable outcome component");
	}
	return component.render(100).join("\n");
}

/** Creates one provider response for summary requests. */
function createAssistantResponse(
	text: string,
	options?: {
		readonly cost?: number;
		readonly stopReason?: "stop" | "length" | "error";
	},
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "fake-api",
		provider: "fake-provider",
		model: "fake-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: {
				input: 0,
				output: options?.cost ?? 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: options?.cost ?? 0,
			},
		},
		stopReason: options?.stopReason ?? "stop",
		timestamp: 1,
	};
}

/** Extracts the single user text sent in one summary request. */
function requestText(context: unknown): string {
	if (!isContext(context)) {
		return "";
	}
	return context.messages
		.flatMap((message) =>
			typeof message.content === "string"
				? [message.content]
				: message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text),
		)
		.join("\n");
}

/** Narrows unknown completion input to the Context shape used by tests. */
function isContext(value: unknown): value is Context {
	return (
		typeof value === "object" &&
		value !== null &&
		"messages" in value &&
		Array.isArray(value.messages)
	);
}

/** Builds a valid projection config that forces summaries for the discarded range without retries. */
function enabledProjectionConfig(): Record<string, unknown> {
	return {
		enabled: true,
		minToolResultTokensL3: 1,
		projectCompactionSource: true,
		summary: {
			enabled: true,
			maxConcurrency: 1,
			retryCount: 0,
			retryDelayMs: 0,
		},
	};
}

/** Writes extension config in the isolated suite directory. */
async function writeConfig(agentDir: string, config: unknown): Promise<void> {
	const configDir = join(agentDir, "agent-suite", "custom-compaction");
	await mkdir(configDir, { recursive: true });
	await writeFile(join(configDir, "config.json"), JSON.stringify(config));
}

/** Writes context-projection configuration in the isolated suite directory. */
async function writeProjectionConfig(
	agentDir: string,
	config: unknown,
): Promise<void> {
	const configDir = join(agentDir, "agent-suite", "context-projection");
	await mkdir(configDir, { recursive: true });
	await writeFile(join(configDir, "config.json"), JSON.stringify(config));
}

/** Writes every configurable compaction prompt with distinct routing markers. */
async function writePromptFiles(dir: string): Promise<PromptFiles> {
	await mkdir(dir, { recursive: true });
	const files = {
		systemPromptFile: join(dir, "system.md"),
		historyPromptFile: join(dir, "history.md"),
		updatePromptFile: join(dir, "update.md"),
		fileCandidatesPromptFile: join(dir, "file-candidates.md"),
		reductionSystemPromptFile: join(dir, "reduction-system.md"),
		reductionPromptFile: join(dir, "reduction.md"),
	};
	await writeFile(files.systemPromptFile, "custom system prompt");
	await writeFile(
		files.historyPromptFile,
		"custom history prompt\n{{fileCandidates}}",
	);
	await writeFile(
		files.updatePromptFile,
		"custom update prompt\n{{fileCandidates}}",
	);
	await writeFile(
		files.fileCandidatesPromptFile,
		"custom file candidates\nread={{readFiles}}\nmodified={{modifiedFiles}}",
	);
	await writeFile(
		files.reductionSystemPromptFile,
		"custom reduction system prompt",
	);
	await writeFile(files.reductionPromptFile, "custom reduction prompt");
	return files;
}

afterEach(() => {
	completeSimpleMock.mockReset();
});

describe("custom-compaction", () => {
	test("projects every eligible unprojected tool result in the compaction source", async () => {
		// Purpose: recent or newly added results in Pi's discarded range must not fall back to arbitrary prefix truncation.
		// Input and expected output: enabled forced projection summarizes one large result before the direct compaction request.
		// Edge case: the generated projection summary exceeds Pi's 2,000-character result cap and must remain complete.
		// Dependencies: isolated projection config, fake session, and ordered completion responses.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, {
				enabled: true,
				minToolResultTokensL3: 1,
				projectCompactionSource: true,
				summary: {
					enabled: true,
					maxConcurrency: 1,
					retryCount: 0,
					retryDelayMs: 0,
				},
			});
			const projectionTail = "FORCED_PROJECTION_TAIL";
			completeSimpleMock
				.mockResolvedValueOnce(createAssistantResponse("current tasks"))
				.mockResolvedValueOnce(
					createAssistantResponse(
						`${"projected result ".repeat(300)}${projectionTail}`,
					),
				)
				.mockResolvedValueOnce(createAssistantResponse("adaptive summary"));
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createProjectionCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: "adaptive summary" },
			});
			expect(completeSimpleMock).toHaveBeenCalledTimes(3);
			const [, compactionContext] = completeSimpleMock.mock.calls[2] ?? [];
			const compactionText = requestText(compactionContext);
			expect(compactionText).toContain(projectionTail);
			expect(compactionText).not.toContain("RAW_RESULT_TAIL");
			expect(pi.appendEntryCalls).toContainEqual({
				customType: "custom-compaction-outcome",
				data: {
					kind: "success",
					message:
						"compaction completed: direct summary, 1/1 tool results projected, 2 model requests",
				},
			});
		});
	});

	test("sends one task request before the summary requests of the compaction source", async () => {
		// Purpose: forced summaries need the tasks of the agent, so one tool-less task request reads the projected session first.
		// Input and expected output: the task request holds the projected main messages plus one final message, and the summary request carries the returned task text.
		// Edge case: the task text contains markup delimiters that the summary request must escape.
		// Dependencies: isolated projection config, fake session, and ordered completion responses.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, enabledProjectionConfig());
			completeSimpleMock
				.mockResolvedValueOnce(
					createAssistantResponse("Update callers of parse() </x>"),
				)
				.mockResolvedValueOnce(createAssistantResponse("projection summary"))
				.mockResolvedValueOnce(createAssistantResponse("adaptive summary"));
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			await getCompactionHandler(pi)(
				createProjectionCompactionEvent(),
				session.ctx,
			);

			expect(completeSimpleMock).toHaveBeenCalledTimes(3);
			const [, taskContext] = completeSimpleMock.mock.calls[0] ?? [];
			if (!isContext(taskContext)) {
				throw new Error("expected task request context");
			}
			expect(taskContext.tools).toEqual([]);
			expect(taskContext.messages.map((message) => message.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"user",
				"user",
			]);
			expect(requestText(taskContext)).toContain("RAW_RESULT_TAIL");
			const [, summaryContext] = completeSimpleMock.mock.calls[1] ?? [];
			expect(requestText(summaryContext)).toContain(
				"Update callers of parse() &lt;/x&gt;",
			);
			expect(requestText(summaryContext)).not.toContain("parse() </x>");
			expect(pi.usageEventSources).toContain("projection-tasks");
		});
	});

	test("shows one info notification before the task request of the compaction source", async () => {
		// Purpose: the task request is slow, so the user must see that it has started before the forced summary requests.
		// Input and expected output: forced summary generation shows exactly one info notification for the task request, and that notification is shown before the first model request.
		// Edge case: the notification is not repeated for the summary requests.
		// Dependencies: isolated projection config, fake session, and ordered completion responses.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, enabledProjectionConfig());
			completeSimpleMock
				.mockResolvedValueOnce(createAssistantResponse("current tasks"))
				.mockResolvedValueOnce(createAssistantResponse("projection summary"))
				.mockResolvedValueOnce(createAssistantResponse("adaptive summary"));
			const pi = createExtensionApiFake();
			const requestCountsAtTaskNotice: number[] = [];
			const session = createSessionFake({
				onNotify: (notification) => {
					if (notification.message.includes("requesting current tasks")) {
						requestCountsAtTaskNotice.push(
							completeSimpleMock.mock.calls.length,
						);
					}
				},
			});
			customCompaction(pi);

			await getCompactionHandler(pi)(
				createProjectionCompactionEvent(),
				session.ctx,
			);

			expect(
				session.notifications.filter((notification) =>
					notification.message.includes("requesting current tasks"),
				),
			).toEqual([
				{
					message: expect.stringContaining("requesting current tasks"),
					type: "info",
				},
			]);
			expect(requestCountsAtTaskNotice).toEqual([0]);
		});
	});

	test("sends no task request when no forced summary will be generated", async () => {
		// Purpose: compaction must not read the whole session when no summary request follows.
		// Input and expected output: disabled summaries, disabled source projection, and no missing candidate each leave only the direct compaction request.
		// Edge case: each case is otherwise a valid enabled projection configuration.
		// Dependencies: isolated projection config, fake session, and completion mock.
		const cases = [
			{ summary: { enabled: false } },
			{ projectCompactionSource: false },
			{ minToolResultTokensL3: 1_000_000 },
		];
		for (const overrides of cases) {
			await withIsolatedAgentDir(async (agentDir) => {
				await writeProjectionConfig(agentDir, {
					...enabledProjectionConfig(),
					...overrides,
				});
				completeSimpleMock.mockReset();
				completeSimpleMock.mockResolvedValue(
					createAssistantResponse("adaptive summary"),
				);
				const pi = createExtensionApiFake();
				const session = createSessionFake();
				customCompaction(pi);

				await getCompactionHandler(pi)(
					createProjectionCompactionEvent(),
					session.ctx,
				);

				expect(completeSimpleMock).toHaveBeenCalledTimes(1);
				expect(
					session.notifications.filter((notification) =>
						notification.message.includes("requesting current tasks"),
					),
				).toHaveLength(0);
			});
		}
	});

	test("sends no task request when every summary already exists", async () => {
		// Purpose: reused projection summaries need no new summary request, so no task request either.
		// Input and expected output: a stored projection summary for the only large result leaves only the direct compaction request.
		// Edge case: the stored replacement has the projection summary marker.
		// Dependencies: isolated projection config, stored projection state entry, fake session, and completion mock.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, enabledProjectionConfig());
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("adaptive summary"),
			);
			const event = createProjectionCompactionEvent();
			(event["branchEntries"] as Record<string, unknown>[]).push({
				type: "custom",
				id: "entry-state",
				parentId: "entry-keep",
				timestamp: "2026-01-01T00:00:00.000Z",
				customType: "context-projection",
				data: {
					projectedEntries: [
						{
							entryId: "entry-result",
							replacementText:
								'<tool_result full_result="omitted" content="summary">\n<notice>n</notice>\n<summary>\nstored\n</summary>\n</tool_result>',
						},
					],
				},
			});
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			await getCompactionHandler(pi)(event, session.ctx);

			expect(completeSimpleMock).toHaveBeenCalledTimes(1);
			expect(
				session.notifications.filter((notification) =>
					notification.message.includes("requesting current tasks"),
				),
			).toHaveLength(0);
		});
	});

	test("shows one error and still generates summaries when the task request fails", async () => {
		// Purpose: a failed task request must be visible and must not stop forced summaries or compaction.
		// Input and expected output: a provider error shows one error notification, the summary request carries no task text, and compaction completes.
		// Edge case: the failed response text must not leak into the summary request.
		// Dependencies: isolated projection config, fake session, and ordered completion responses.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, enabledProjectionConfig());
			completeSimpleMock
				.mockResolvedValueOnce({
					...createAssistantResponse("LEAKED-TASK-TEXT", {
						stopReason: "error",
					}),
					errorMessage: "task provider failed",
				})
				.mockResolvedValueOnce(createAssistantResponse("projection summary"))
				.mockResolvedValueOnce(createAssistantResponse("adaptive summary"));
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createProjectionCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: "adaptive summary" },
			});
			expect(
				session.notifications.filter((entry) => entry.type === "error"),
			).toHaveLength(1);
			expect(completeSimpleMock).toHaveBeenCalledTimes(3);
			const [, summaryContext] = completeSimpleMock.mock.calls[1] ?? [];
			expect(requestText(summaryContext)).not.toContain("LEAKED-TASK-TEXT");
		});
	});

	test("writes the task request error to stderr when Pi has no UI", async () => {
		// Purpose: headless compaction must still tell the user about a failed task request.
		// Input and expected output: one failed task request writes one newline-terminated line to stderr and no notification.
		// Edge case: stderr is restored after the run.
		// Dependencies: isolated projection config, fake session without UI, captured process.stderr.write, and ordered completion responses.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, enabledProjectionConfig());
			completeSimpleMock
				.mockResolvedValueOnce({
					...createAssistantResponse("", { stopReason: "error" }),
					errorMessage: "task provider failed",
				})
				.mockResolvedValueOnce(createAssistantResponse("projection summary"))
				.mockResolvedValueOnce(createAssistantResponse("adaptive summary"));
			const pi = createExtensionApiFake();
			const session = createSessionFake({ hasUI: false });
			customCompaction(pi);
			const written: string[] = [];
			const originalWrite = process.stderr.write;
			process.stderr.write = ((chunk: string | Uint8Array): boolean => {
				written.push(String(chunk));
				return true;
			}) as typeof process.stderr.write;
			try {
				const result = await getCompactionHandler(pi)(
					createProjectionCompactionEvent(),
					session.ctx,
				);

				expect(result).toMatchObject({
					compaction: { summary: "adaptive summary" },
				});
			} finally {
				process.stderr.write = originalWrite;
			}

			expect(written).toHaveLength(1);
			expect(written[0]).toEndWith("\n");
			expect(written[0]).toContain("task provider failed");
			expect(session.notifications).toEqual([]);
		});
	});

	test("shows no error when the task request is aborted", async () => {
		// Purpose: a user abort must stop compaction quietly.
		// Input and expected output: an abort during the task request shows no error notification and returns no custom result.
		// Edge case: retryCount is zero, so the abort is the only failure source.
		// Dependencies: isolated projection config, fake session, and one controlled abort signal.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, enabledProjectionConfig());
			const controller = new AbortController();
			completeSimpleMock.mockImplementationOnce(async () => {
				controller.abort();
				throw new DOMException("aborted", "AbortError");
			});
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createProjectionCompactionEvent(controller.signal),
				session.ctx,
			);

			expect(result).toBeUndefined();
			expect(
				session.notifications.filter((entry) => entry.type === "error"),
			).toHaveLength(0);
		});
	});

	test("uses Pi truncation when compaction-source projection is disabled", async () => {
		// Purpose: the opt-out must preserve the previously agreed Pi fallback behavior.
		// Input and expected output: explicit false skips helper projection and runs only direct compaction.
		// Edge case: the result remains larger than the L3 threshold.
		// Dependencies: isolated projection config and completion request capture.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, {
				enabled: true,
				minToolResultTokensL3: 1,
				projectCompactionSource: false,
				summary: { enabled: true },
			});
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("adaptive summary"),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createProjectionCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: "adaptive summary" },
			});
			expect(completeSimpleMock).toHaveBeenCalledTimes(1);
			const [, compactionContext] = completeSimpleMock.mock.calls[0] ?? [];
			expect(requestText(compactionContext)).not.toContain("RAW_RESULT_TAIL");
		});
	});

	test("falls back to Pi truncation when forced projection fails", async () => {
		// Purpose: one failed helper summary must not block durable compaction.
		// Input and expected output: an output-limit response is rejected, then direct compaction succeeds with Pi serialization.
		// Edge case: projection retry count is zero.
		// Dependencies: isolated projection config and ordered completion responses.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, {
				enabled: true,
				minToolResultTokensL3: 1,
				projectCompactionSource: true,
				summary: {
					enabled: true,
					maxConcurrency: 1,
					retryCount: 0,
					retryDelayMs: 0,
				},
			});
			completeSimpleMock
				.mockResolvedValueOnce(createAssistantResponse("current tasks"))
				.mockResolvedValueOnce(
					createAssistantResponse("incomplete", { stopReason: "length" }),
				)
				.mockResolvedValueOnce(createAssistantResponse("adaptive summary"));
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createProjectionCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: "adaptive summary" },
			});
			expect(completeSimpleMock).toHaveBeenCalledTimes(3);
			const [, compactionContext] = completeSimpleMock.mock.calls[2] ?? [];
			expect(requestText(compactionContext)).not.toContain("RAW_RESULT_TAIL");
		});
	});

	test("stops before final compaction when forced projection is cancelled", async () => {
		// Purpose: cancellation during forced projection must not start the durable summary request.
		// Input and expected output: the helper response arrives after abort and the compaction handler returns no custom result.
		// Edge case: the helper provider itself returns a successful response after cancellation.
		// Dependencies: isolated projection config and one controlled abort signal.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeProjectionConfig(agentDir, {
				enabled: true,
				minToolResultTokensL3: 1,
				projectCompactionSource: true,
				summary: {
					enabled: true,
					maxConcurrency: 1,
					retryCount: 0,
					retryDelayMs: 0,
				},
			});
			const controller = new AbortController();
			completeSimpleMock
				.mockResolvedValueOnce(createAssistantResponse("current tasks"))
				.mockImplementationOnce(async () => {
					controller.abort();
					return createAssistantResponse("projection summary");
				});
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createProjectionCompactionEvent(controller.signal),
				session.ctx,
			);

			expect(result).toBeUndefined();
			expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		});
	});

	test("returns one adaptive result with isolated replay streams and Pi's fixed boundary", async () => {
		await withIsolatedAgentDir(async () => {
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("adaptive summary", { cost: 0.6 }),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(undefined, undefined, true),
				session.ctx,
			);

			expect(result).toEqual({
				compaction: {
					summary: "adaptive summary",
					firstKeptEntryId: "entry-keep",
					tokensBefore: 1_234,
					details: {
						readFiles: ["a.ts"],
						modifiedFiles: ["b.ts"],
					},
				},
			});
			expect(completeSimpleMock).toHaveBeenCalledTimes(1);
			const [, context, options] = completeSimpleMock.mock.calls[0] ?? [];
			const normalized = normalizeContext(context);
			expect(normalized.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
			]);
			expect(getCurrentTools(normalized.messages)).toEqual([]);
			expect(options).toMatchObject({
				reasoning: "high",
				sessionId: expect.stringMatching(AUXILIARY_SESSION_ID_PATTERN),
			});
			expect(pi.appendEntryCalls).toContainEqual({
				customType: "custom-compaction-outcome",
				data: {
					kind: "success",
					message: "compaction completed: direct summary, 1 model request",
				},
			});
			expect(pi.entryRenderers).toHaveLength(1);
			expect(pi.entryRenderers[0]?.customType).toBe(
				"custom-compaction-outcome",
			);
			expect(session.notifications).toEqual([
				{
					message: "[custom-compaction] adaptive compaction started",
					type: "info",
				},
				{
					message: "[custom-compaction] planning compaction budgets...",
					type: "info",
				},
				{
					message: "[custom-compaction] creating final summary...",
					type: "info",
				},
				{
					message:
						"[custom-compaction] compaction completed: direct summary, 1 model request",
					type: "info",
				},
			]);
		});
	});

	test("renders persisted outcomes without adding model context", async () => {
		// Purpose: terminal custom-compaction outcomes must survive transcript redraw as TUI-only entries.
		// Input and expected output: one persisted success entry renders its exact user-visible message.
		// Edge case: rendering occurs after a fresh extension instance registers the renderer.
		// Dependencies: in-memory ExtensionAPI fake and Pi Text component contract.
		await withIsolatedAgentDir(async () => {
			const pi = createExtensionApiFake();
			customCompaction(pi);

			const rendered = renderOutcomeEntry(pi, {
				kind: "success",
				message: "compaction completed: direct summary, 1 model request",
			});

			expect(rendered).toContain(
				"[custom-compaction] compaction completed: direct summary, 1 model request",
			);
		});
	});

	test("yields one macrotask after publishing start progress", async () => {
		// Purpose: Pi must receive the start message before synchronous adaptive planning can occupy the event loop.
		// Input and expected output: a timer queued by the start notification runs before the first model completion.
		// Edge case: the direct path otherwise reaches completion without an asynchronous planning boundary.
		// Dependencies: fake Pi UI notification, one deterministic timer gate, and mocked completion.
		await withIsolatedAgentDir(async () => {
			let macrotaskYielded = false;
			let yieldedBeforeCompletion = false;
			completeSimpleMock.mockImplementation(async () => {
				yieldedBeforeCompletion = macrotaskYielded;
				return createAssistantResponse("yielded summary");
			});
			const pi = createExtensionApiFake();
			const session = createSessionFake({
				onNotify: (notification) => {
					if (
						notification.message ===
						"[custom-compaction] adaptive compaction started"
					) {
						setTimeout(() => {
							macrotaskYielded = true;
						}, 0);
					}
				},
			});
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: expect.stringContaining("yielded summary") },
			});
			expect(yieldedBeforeCompletion).toBeTrue();
		});
	});

	test("yields one macrotask after publishing the outcome", async () => {
		// Purpose: Pi must render the informative outcome before its standard compaction completion replaces custom notifications.
		// Input and expected output: a timer queued by the completion notification runs before the handler resolves.
		// Edge case: the direct model request completes immediately.
		// Dependencies: fake Pi UI notification, one deterministic timer marker, and mocked completion.
		await withIsolatedAgentDir(async () => {
			let outcomeRendered = false;
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("outcome summary"),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake({
				onNotify: (notification) => {
					if (notification.message.includes("compaction completed:")) {
						setTimeout(() => {
							outcomeRendered = true;
						}, 0);
					}
				},
			});
			customCompaction(pi);

			await getCompactionHandler(pi)(createCompactionEvent(), session.ctx);

			expect(outcomeRendered).toBeTrue();
		});
	});

	test("emits no adaptive progress without Pi UI", async () => {
		// Purpose: headless compaction must not emit informational progress notifications.
		// Input and expected output: successful direct compaction with hasUI false returns a result and no notifications.
		// Edge case: model completion still runs normally without UI.
		// Dependencies: isolated config, fake headless Pi context, and mocked completion.
		await withIsolatedAgentDir(async () => {
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("headless summary"),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake({ hasUI: false });
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: expect.stringContaining("headless summary") },
			});
			expect(session.notifications).toEqual([]);
		});
	});

	test("uses configured prompts and model settings", async () => {
		// Purpose: public runtime selection and prompt overrides must remain effective for the adaptive final request.
		// Input and expected output: absolute prompts and provider/model/variant select the configured model and update prompt.
		// Edge case: the model ID contains additional slashes after the provider.
		// Dependencies: isolated prompt files, fake registry auth, and mocked completion.
		await withIsolatedAgentDir(async (agentDir) => {
			const prompts = await writePromptFiles(join(agentDir, "prompts"));
			await writeConfig(agentDir, {
				enabled: true,
				...prompts,
				model: {
					id: "configured/model/variant",
					thinking: "medium",
				},
			});
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("configured summary"),
			);
			const configuredModel = createModel("configured", "model/variant");
			const pi = createExtensionApiFake();
			const session = createSessionFake({ configuredModel });
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: "configured summary" },
			});
			expect(session.requestedModels).toEqual([configuredModel]);
			const [model, context, options] = completeSimpleMock.mock.calls[0] ?? [];
			expect(model).toBe(configuredModel);
			expect(context).toMatchObject({ systemPrompt: "custom system prompt" });
			const finalRequestText = requestText(context);
			expect(finalRequestText).toContain("custom update prompt");
			expect(finalRequestText).toContain(
				"custom file candidates\nread=a.ts\nmodified=b.ts",
			);
			expect(options).toMatchObject({
				reasoning: "medium",
				apiKey: "key-configured-model/variant",
				headers: { "x-test-model": "model/variant" },
			});
		});
	});

	test("renders file candidates through history prompts and omits empty candidates", async () => {
		// Purpose: final prompt rendering must route the configured file fragment without exposing empty file metadata.
		// Input and expected output: a history request receives both lists, while an update request with empty lists receives no fragment.
		// Edge case: removing the previous summary selects the history prompt without changing the file macro contract.
		// Dependencies: isolated prompt files, fake compaction events, and captured model contexts.
		await withIsolatedAgentDir(async (agentDir) => {
			const prompts = await writePromptFiles(join(agentDir, "prompts"));
			await writeConfig(agentDir, { enabled: true, ...prompts });
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("rendered summary"),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const historyEvent = createCompactionEvent();
			const historyPreparation = historyEvent["preparation"] as Record<
				string,
				unknown
			>;
			delete historyPreparation["previousSummary"];
			await getCompactionHandler(pi)(historyEvent, session.ctx);

			const emptyFileOps = {
				read: new Set<string>(),
				written: new Set<string>(),
				edited: new Set<string>(),
			};
			await getCompactionHandler(pi)(
				createCompactionEvent(new AbortController().signal, emptyFileOps),
				session.ctx,
			);

			const historyText = requestText(completeSimpleMock.mock.calls[0]?.[1]);
			expect(historyText).toContain("custom history prompt");
			expect(historyText).toContain(
				"custom file candidates\nread=a.ts\nmodified=b.ts",
			);
			const emptyUpdateText = requestText(
				completeSimpleMock.mock.calls[1]?.[1],
			);
			expect(emptyUpdateText).toContain("custom update prompt");
			expect(emptyUpdateText).not.toContain("custom file candidates");
			expect(emptyUpdateText).not.toContain("{{fileCandidates}}");
		});
	});

	test("does not inject file candidates when the selected prompt omits its macro", async () => {
		// Purpose: custom final prompts must control whether file guidance participates in the request.
		// Input and expected output: a configured update prompt without the fragment macro receives no candidate text despite non-empty file operations.
		// Edge case: the separately configured file-candidate prompt remains valid but unused.
		// Dependencies: isolated prompt files and captured final model context.
		await withIsolatedAgentDir(async (agentDir) => {
			const prompts = await writePromptFiles(join(agentDir, "prompts"));
			await writeFile(prompts.updatePromptFile, "custom update without macro");
			await writeConfig(agentDir, { enabled: true, ...prompts });
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("summary without file candidates"),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(result).toMatchObject({
				compaction: { summary: "summary without file candidates" },
			});
			const finalRequestText = requestText(
				completeSimpleMock.mock.calls[0]?.[1],
			);
			expect(finalRequestText).toContain("custom update without macro");
			expect(finalRequestText).not.toContain("custom file candidates");
		});
	});

	test("routes configured reduction prompts only to intermediate requests", async () => {
		// Purpose: final and intermediate requests must use independently configurable prompt pairs.
		// Input and expected output: a constrained model triggers reduction with custom reduction prompts before a custom final request.
		// Edge case: the configured final system prompt must not leak into intermediate requests.
		// Dependencies: isolated prompt files, fake constrained model, and mocked completion.
		await withIsolatedAgentDir(async (agentDir) => {
			const prompts = await writePromptFiles(join(agentDir, "prompts"));
			await writeConfig(agentDir, {
				enabled: true,
				...prompts,
				model: { id: "configured/reducer" },
			});
			completeSimpleMock.mockImplementation(async (_model, context) =>
				createAssistantResponse(
					requestText(context).includes("custom reduction prompt")
						? "reduced checkpoint"
						: "configured final summary",
				),
			);
			const configuredModel = {
				...createModel("configured", "reducer", 1_500),
				maxTokens: 96,
			};
			const pi = createExtensionApiFake();
			const session = createSessionFake({ configuredModel });
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(result).toBeDefined();
			const contexts = completeSimpleMock.mock.calls.map(
				([, context]) => context,
			);
			const reductionContexts = contexts.filter((context) =>
				requestText(context).includes("custom reduction prompt"),
			);
			expect(reductionContexts.length).toBeGreaterThan(0);
			for (const context of reductionContexts) {
				expect(context).toMatchObject({
					systemPrompt: "custom reduction system prompt",
				});
			}
			const finalContext = contexts.at(-1);
			expect(finalContext).toMatchObject({
				systemPrompt: "custom system prompt",
			});
			expect(requestText(finalContext)).toContain("custom update prompt");
		});
	});

	test("rejects relative configurable prompt paths during startup", async () => {
		// Purpose: configured prompt loading must not depend on the process working directory.
		// Input and expected output: every configurable prompt field rejects a plain relative path.
		// Edge case: fields are checked independently while the extension is enabled.
		// Dependencies: isolated config and in-memory ExtensionAPI fake.
		for (const key of [
			"systemPromptFile",
			"historyPromptFile",
			"updatePromptFile",
			"fileCandidatesPromptFile",
			"reductionSystemPromptFile",
			"reductionPromptFile",
		] as const) {
			await withIsolatedAgentDir(async (agentDir) => {
				await writeConfig(agentDir, { enabled: true, [key]: `${key}.md` });
				expect(() => customCompaction(createExtensionApiFake())).toThrow(
					`[custom-compaction] ${key} must be an absolute path`,
				);
			});
		}
	});

	test.each([
		"~/prompt.md",
		"$HOME/prompt.md",
		`\${HOME}/prompt.md`,
	])("accepts home-prefixed configurable prompt path %s during startup", async (path) => {
		// Purpose: supported home aliases must pass the synchronous startup path boundary.
		// Input and expected output: an enabled config with one home-prefixed prompt path registers without throwing.
		// Edge case: all supported home alias spellings are covered before asynchronous file loading.
		// Dependencies: isolated config and in-memory ExtensionAPI fake.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeConfig(agentDir, { enabled: true, systemPromptFile: path });
			expect(() => customCompaction(createExtensionApiFake())).not.toThrow();
		});
	});

	test("reports invalid config only when Pi UI is available", async () => {
		// Purpose: invalid config must return control to Pi and provide one exact interactive warning.
		// Input and expected output: unsupported config produces a warning with UI and remains silent without UI.
		// Edge case: neither path calls the summarization model.
		// Dependencies: isolated config and fake UI modes.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeConfig(agentDir, { enabled: true, unsupported: true });
			for (const hasUI of [true, false]) {
				const pi = createExtensionApiFake();
				const session = createSessionFake({ hasUI });
				customCompaction(pi);

				const result = await getCompactionHandler(pi)(
					createCompactionEvent(),
					session.ctx,
				);

				expect(result).toBeUndefined();
				expect(session.notifications).toEqual(
					hasUI
						? [
								{
									message: expect.stringContaining(
										'unsupported key "unsupported"',
									),
									type: "warning",
								},
							]
						: [],
				);
			}
			expect(completeSimpleMock).not.toHaveBeenCalled();
		});
	});

	test("rejects legacy model fields without fallback", async () => {
		// Purpose: custom compaction must accept only the shared model-settings object.
		// Input and expected output: legacy string model and reasoning fields both stop compaction with a warning.
		// Edge case: each legacy config is otherwise enabled and valid.
		// Dependencies: isolated config, fake Pi UI, and fake completion.
		await withIsolatedAgentDir(async (agentDir) => {
			for (const legacyConfig of [
				{ enabled: true, model: "configured/model" },
				{ enabled: true, reasoning: "medium" },
			]) {
				await writeConfig(agentDir, legacyConfig);
				const pi = createExtensionApiFake();
				const session = createSessionFake({ hasUI: true });
				customCompaction(pi);

				expect(
					await getCompactionHandler(pi)(createCompactionEvent(), session.ctx),
				).toBeUndefined();
				expect(session.notifications).toHaveLength(1);
			}
			expect(completeSimpleMock).not.toHaveBeenCalled();
		});
	});

	test("retries transient failures with one stable request ID", async () => {
		// Purpose: model transport failures must use configured retries without changing logical request identity.
		// Input and expected output: one retryable rejection followed by success returns compaction after two calls.
		// Edge case: zero retry delay keeps the test deterministic.
		// Dependencies: isolated retry config and mocked completion.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeConfig(agentDir, {
				enabled: true,
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
			});
			let attempts = 0;
			completeSimpleMock.mockImplementation(async () => {
				attempts += 1;
				if (attempts === 1) {
					throw new Error("network error");
				}
				return createAssistantResponse("retried summary");
			});
			const pi = createExtensionApiFake();
			const session = createSessionFake();
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(session.notifications).toEqual([
				{
					message: "[custom-compaction] adaptive compaction started",
					type: "info",
				},
				{
					message: "[custom-compaction] planning compaction budgets...",
					type: "info",
				},
				{
					message: "[custom-compaction] creating final summary...",
					type: "info",
				},
				{
					message: "[custom-compaction] retrying final summary: attempt 2/2",
					type: "info",
				},
				{
					message:
						"[custom-compaction] compaction completed: direct summary, 1 model request, 1 retry",
					type: "info",
				},
			]);
			expect(result).toMatchObject({
				compaction: { summary: "retried summary" },
			});
			expect(completeSimpleMock).toHaveBeenCalledTimes(2);
			const firstOptions = completeSimpleMock.mock.calls[0]?.[2];
			const secondOptions = completeSimpleMock.mock.calls[1]?.[2];
			expect(firstOptions?.sessionId).toMatch(AUXILIARY_SESSION_ID_PATTERN);
			expect(secondOptions?.sessionId).toBe(firstOptions?.sessionId);
		});
	});

	test("reports exhausted response failure and returns native fallback", async () => {
		// Purpose: an accepted custom attempt must not persist partial output after configured retries fail.
		// Input and expected output: two output-limit responses produce one exact warning and no custom result.
		// Edge case: the model returns text, but stopReason length makes both responses invalid.
		// Dependencies: isolated retry config, fake UI, and mocked completion.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeConfig(agentDir, {
				enabled: true,
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
			});
			completeSimpleMock.mockResolvedValue(
				createAssistantResponse("partial", { stopReason: "length" }),
			);
			const pi = createExtensionApiFake();
			const session = createSessionFake({ hasUI: true });
			customCompaction(pi);

			const result = await getCompactionHandler(pi)(
				createCompactionEvent(),
				session.ctx,
			);

			expect(result).toBeUndefined();
			expect(completeSimpleMock).toHaveBeenCalledTimes(2);
			expect(session.notifications).toEqual([
				{
					message: "[custom-compaction] adaptive compaction started",
					type: "info",
				},
				{
					message: "[custom-compaction] planning compaction budgets...",
					type: "info",
				},
				{
					message: "[custom-compaction] creating final summary...",
					type: "info",
				},
				{
					message: "[custom-compaction] retrying final summary: attempt 2/2",
					type: "info",
				},
				{
					message:
						"[custom-compaction] adaptive compaction failed after 1 model request and 1 retry: final response reached its output limit; using standard compaction",
					type: "warning",
				},
			]);
			expect(pi.appendEntryCalls).toContainEqual({
				customType: "custom-compaction-outcome",
				data: {
					kind: "fallback",
					message:
						"adaptive compaction failed after 1 model request and 1 retry: final response reached its output limit; using standard compaction",
				},
			});
		});
	});

	test("returns native fallback when model or authentication is unavailable", async () => {
		// Purpose: missing runtime dependencies must not call a model or produce partial compaction.
		// Input and expected output: unavailable main model and failed summarizer auth each return no custom result with a warning.
		// Edge case: failures occur before adaptive requests and therefore have no helper cost entries.
		// Dependencies: fake model registry and UI only.
		await withIsolatedAgentDir(async () => {
			const cases = [
				createSessionFake({ currentModel: undefined }),
				createSessionFake({ authFailure: "missing token" }),
			];
			for (const session of cases) {
				const pi = createExtensionApiFake();
				customCompaction(pi);
				const result = await getCompactionHandler(pi)(
					createCompactionEvent(),
					session.ctx,
				);
				expect(result).toBeUndefined();
				expect(session.notifications).toHaveLength(1);
				expect(session.notifications[0]?.type).toBe("warning");
			}
			expect(completeSimpleMock).not.toHaveBeenCalled();
		});
	});
});
