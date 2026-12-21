import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
} from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import { CHILD_AGENT_PROCESS_ENV } from "../../shared/child-agent-environment.ts";
import vision, { isMultimodal } from "./index";

const BACKGROUND_TASK_ID_PATTERN = /task (bg-\d+)/;

type Handler = (...args: never[]) => unknown;

function createPi(activeTools: string[] = ["read"]): ExtensionAPI & {
	readonly tools: ToolDefinition[];
	readonly handlers: Map<string, Handler[]>;
	readonly notifications: Array<{
		readonly message: string;
		readonly type: string;
	}>;
	readonly usageEvents: unknown[];
} {
	const tools: ToolDefinition[] = [];
	const handlers = new Map<string, Handler[]>();
	const notifications: Array<{
		readonly message: string;
		readonly type: string;
	}> = [];
	const usageEvents: unknown[] = [];
	return {
		tools,
		handlers,
		notifications,
		usageEvents,
		on(event: string, handler: Handler) {
			const registered = handlers.get(event) ?? [];
			registered.push(handler);
			handlers.set(event, registered);
		},
		registerTool(tool: ToolDefinition) {
			const idx = tools.findIndex((t) => t.name === tool.name);
			if (idx >= 0) {
				tools[idx] = tool;
			} else {
				tools.push(tool);
			}
		},
		getAllTools: () => [{ name: "read" }, ...tools],
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools.splice(0, activeTools.length, ...names);
		},
		getThinkingLevel: () => "off",
		events: {
			emit(name: string, value: unknown) {
				if (name === "pi-agent-suite.usage.record.v1") {
					usageEvents.push(value);
				}
			},
			on: () => () => {},
		},
	} as unknown as ExtensionAPI & {
		readonly tools: ToolDefinition[];
		readonly handlers: Map<string, Handler[]>;
		readonly notifications: Array<{
			readonly message: string;
			readonly type: string;
		}>;
		readonly usageEvents: unknown[];
	};
}

function context(model: { readonly input: readonly string[] }) {
	return {
		cwd: "/tmp",
		hasUI: true,
		mode: "tui" as const,
		model,
		ui: {
			notify(_message: string, _type: string) {
				return undefined;
			},
		},
		modelRegistry: {
			find: () =>
				({
					provider: "p",
					id: "m",
					input: ["text", "image"],
					contextWindow: 100_000,
				}) as never,
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
	};
}

function configuredFile() {
	return {
		kind: "found" as const,
		file: {
			content: '{"enabled":true,"model":{"id":"p/m"}}',
			path: "/tmp/config.json",
			displayPath: "/tmp/config.json",
			directory: "/tmp",
		},
	};
}

async function startConfiguredTextOnlyTool(
	completeSimple?: NonNullable<Parameters<typeof vision>[1]>["completeSimple"],
) {
	const pi = createPi();
	getOrCreateBackgroundTaskCoordinator(pi);
	vision(pi, {
		readConfigFile: async () => configuredFile(),
		...(completeSimple === undefined ? {} : { completeSimple }),
	});
	for (const handler of pi.handlers.get("session_start") ?? []) {
		await handler({} as never, context({ input: ["text"] }) as never);
	}
	const tool = pi.tools[0];
	if (tool === undefined) {
		throw new Error("tool was not registered");
	}
	return tool;
}

describe("vision extension", () => {
	test("identifies image-capable models", () => {
		expect(isMultimodal({ input: ["text", "image"] })).toBe(true);
		expect(isMultimodal({ input: ["text"] })).toBe(false);
	});

	test("shows the tool only for configured text-only models while preserving other tools", async () => {
		const pi = createPi();
		vision(pi, { readConfigFile: async () => configuredFile() });
		const start = pi.handlers.get("session_start")?.[0];
		await start?.({} as never, context({ input: ["text"] }) as never);
		expect(pi.getActiveTools()).toEqual(["read", "describe_image"]);
		const select = pi.handlers.get("model_select")?.[0];
		select?.({ model: { input: ["text", "image"] } } as never, {} as never);
		expect(pi.getActiveTools()).toEqual(["read"]);
	});

	/**
	 * Proves text-only model availability remains subordinate to upstream restrictions.
	 * Input and expected output: configured vision is eligible, while an upstream layer permits only read.
	 * Edge case: the later model lifecycle event must not restore the restricted vision tool.
	 * Dependencies: shared active-tool composition and vision model synchronization.
	 */
	test("keeps the text-only model tool behind upstream restrictions", async () => {
		const pi = createPi();
		vision(pi, { readConfigFile: async () => configuredFile() });
		getAgentRuntimeComposition(pi).setRestrictiveToolNames("upstream", [
			"read",
		]);

		await pi.handlers.get("session_start")?.[0]?.(
			{} as never,
			context({ input: ["text"] }) as never,
		);

		expect(pi.getActiveTools()).toEqual(["read"]);
	});

	test("hides the tool and stays silent when configuration is missing", async () => {
		const pi = createPi(["read", "describe_image"]);
		vision(pi, { readConfigFile: async () => ({ kind: "missing" }) });
		const ui = {
			notify(message: string, type: string) {
				pi.notifications.push({ message, type });
			},
		};
		await pi.handlers.get("session_start")?.[0]?.(
			{} as never,
			{ ...context({ input: ["text"] }), ui } as never,
		);
		expect(pi.getActiveTools()).toEqual(["read"]);
		expect(pi.notifications).toEqual([]);
	});

	test("warns and hides the tool when explicitly enabled without a model ID", async () => {
		const pi = createPi(["read", "describe_image"]);
		vision(pi, {
			readConfigFile: async () => ({
				...configuredFile(),
				file: { ...configuredFile().file, content: '{"enabled":true}' },
			}),
		});
		const ui = {
			notify(message: string, type: string) {
				pi.notifications.push({ message, type });
			},
		};
		await pi.handlers.get("session_start")?.[0]?.(
			{} as never,
			{ ...context({ input: ["text"] }), ui } as never,
		);
		expect(pi.getActiveTools()).toEqual(["read"]);
		expect(pi.notifications[0]?.message).toContain("model.id");
	});

	test("hides the tool when configuration disables it", async () => {
		const pi = createPi(["read", "describe_image"]);
		vision(pi, {
			readConfigFile: async () => ({
				...configuredFile(),
				file: {
					...configuredFile().file,
					content: '{"enabled":false,"model":{"id":"p/m"}}',
				},
			}),
		});
		await pi.handlers.get("session_start")?.[0]?.(
			{} as never,
			context({ input: ["text"] }) as never,
		);
		expect(pi.getActiveTools()).toEqual(["read"]);
	});

	test("warns and hides the tool for malformed configuration", async () => {
		const pi = createPi(["read", "describe_image"]);
		vision(pi, {
			readConfigFile: async () => ({
				...configuredFile(),
				file: { ...configuredFile().file, content: "{" },
			}),
		});
		const ui = {
			notify(message: string, type: string) {
				pi.notifications.push({ message, type });
			},
		};
		await pi.handlers.get("session_start")?.[0]?.(
			{} as never,
			{ ...context({ input: ["text"] }), ui } as never,
		);
		expect(pi.getActiveTools()).toEqual(["read"]);
		expect(pi.notifications[0]?.message).toContain("invalid JSON");
	});

	test("defines one required image path and prompt", async () => {
		// Purpose: the public tool contract accepts exactly one required image path.
		// Input and expected output: the registered TypeBox schema requires image_path and prompt with a non-empty path,
		// a documented description, and a bounded prompt.
		// Dependencies: the extension registration exposes the schema.
		const tool = await startConfiguredTextOnlyTool();
		const schema = tool.parameters as {
			readonly required?: readonly string[];
			readonly properties?: Record<
				string,
				{
					readonly minLength?: number;
					readonly maxLength?: number;
					readonly description?: string;
				}
			>;
		};
		expect(schema.required).toEqual(["image_path", "prompt"]);
		expect(schema.properties?.["image_path"]?.minLength).toBe(1);
		expect(
			schema.properties?.["image_path"]?.description?.length ?? 0,
		).toBeGreaterThan(0);
		expect(schema.properties?.["prompt"]?.minLength).toBe(1);
		expect(schema.properties?.["prompt"]?.maxLength).toBe(2048);
		expect(
			schema.properties?.["prompt"]?.description?.length ?? 0,
		).toBeGreaterThan(0);
	});

	test("describes one image and returns a load failure as text", async () => {
		// Purpose: a call performs one image delegation and preserves recoverable image errors in the result.
		// Input and expected output: a PNG file path returns the vision description; a missing path returns formatted error text.
		// Edge case: the provider is called once for one valid image and not called when loading fails.
		// Dependencies: the extension uses loadImage and describeImage through its public execute boundary.
		const directory = await mkdtemp(join(tmpdir(), "vision-index-"));
		await writeFile(
			join(directory, "test.png"),
			Buffer.from("iVBORw0KGgo=", "base64"),
		);
		let calls = 0;
		const tool = await startConfiguredTextOnlyTool(async () => {
			calls += 1;
			return {
				content: [{ type: "text", text: "a tiny PNG" }],
				stopReason: "stop",
			} as never;
		});
		const toolContext = {
			...context({ input: ["text"] }),
			cwd: directory,
		} as never;
		const success = await tool.execute(
			"id",
			{
				image_path: "test.png",
				prompt: "Describe it",
			},
			undefined,
			() => {},
			toolContext,
		);
		expect(success.content).toEqual([{ type: "text", text: "a tiny PNG" }]);
		expect(calls).toBe(1);
		const failure = await tool.execute(
			"id",
			{ image_path: "missing.png", prompt: "Describe it" },
			undefined,
			() => {},
			toolContext,
		);
		expect(failure.content).toEqual([
			{ type: "text", text: "[error: not_found — missing.png was not found]" },
		]);
		expect(calls).toBe(1);
	});

	test("publishes one complete vision response", async () => {
		// Purpose: a successful vision tool call must publish its complete accepted response once.
		// Input and expected output: one image completion emits source vision with the original AssistantMessage usage.
		// Edge case: publication occurs after the delegate accepts the final response.
		// Dependencies: isolated image fixture, fake model completion, and fake extension event bus.
		const directory = await mkdtemp(join(tmpdir(), "vision-usage-"));
		await writeFile(
			join(directory, "test.png"),
			Buffer.from("iVBORw0KGgo=", "base64"),
		);
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "a tiny PNG" }],
			api: "test-api",
			provider: "p",
			model: "m",
			usage: {
				input: 1,
				output: 2,
				cacheRead: 3,
				cacheWrite: 4,
				totalTokens: 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
			},
			stopReason: "stop",
			timestamp: 10,
		};
		try {
			const pi = createPi();
			vision(pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async () => message,
			});
			await pi.handlers.get("session_start")?.[0]?.(
				{} as never,
				context({ input: ["text"] }) as never,
			);
			const tool = pi.tools[0];
			if (tool === undefined) {
				throw new Error("tool was not registered");
			}

			await tool.execute(
				"id",
				{ image_path: "test.png", prompt: "Describe it" },
				undefined,
				() => {},
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);

			expect(pi.usageEvents).toHaveLength(1);
			expect(pi.usageEvents[0]).toMatchObject({ source: "vision", message });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("throws global parameter errors and redirects multimodal calls", async () => {
		const pi = createPi();
		vision(pi, { readConfigFile: async () => ({ kind: "missing" }) });
		const tool = pi.tools[0];
		if (tool === undefined) {
			throw new Error("tool was not registered");
		}
		await expect(
			tool.execute(
				"id",
				{ image_path: "image.png", prompt: "x" },
				undefined,
				() => {},
				context({ input: ["text"] }) as never,
			),
		).rejects.toThrow("not_configured");
		const redirect = await tool.execute(
			"id",
			{ image_path: "image.png", prompt: "x" },
			undefined,
			() => {},
			context({ input: ["text", "image"] }) as never,
		);
		const redirectContent = redirect.content[0];
		expect(redirect.content).toHaveLength(1);
		expect(redirectContent?.type).toBe("text");
		expect(
			redirectContent?.type === "text" && redirectContent.text.length > 0,
		).toBe(true);
	});
});

interface VisionSentMessage {
	readonly message: {
		readonly customType?: string;
		readonly content?: string;
		readonly details?: BackgroundTaskResultDetails;
	};
	readonly options: unknown;
}

function createBackgroundVisionPi(): {
	readonly pi: ExtensionAPI;
	readonly tools: ToolDefinition[];
	readonly handlers: Map<string, Handler[]>;
	readonly sentMessages: VisionSentMessage[];
	readonly waitForSentMessages: (
		targetCount: number,
		timeoutMs?: number,
	) => Promise<void>;
} {
	const events = createEventBus();
	const tools: ToolDefinition[] = [];
	const handlers = new Map<string, Handler[]>();
	const sentMessages: VisionSentMessage[] = [];
	const activeTools = ["read"];
	const waiters: Array<{
		readonly targetCount: number;
		readonly resolve: () => void;
	}> = [];

	const notifyWaiters = (): void => {
		for (let i = waiters.length - 1; i >= 0; i -= 1) {
			const waiter = waiters[i];
			if (waiter !== undefined && sentMessages.length >= waiter.targetCount) {
				waiters.splice(i, 1);
				waiter.resolve();
			}
		}
	};

	const pi = {
		events,
		tools,
		handlers,
		sentMessages,
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(tool: ToolDefinition) {
			const idx = tools.findIndex((t) => t.name === tool.name);
			if (idx >= 0) {
				tools[idx] = tool;
			} else {
				tools.push(tool);
			}
		},
		sendMessage(message: VisionSentMessage["message"], options?: unknown) {
			sentMessages.push({ message, options });
			notifyWaiters();
		},
		getAllTools: () => [{ name: "read" }, ...tools],
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools.splice(0, activeTools.length, ...names);
		},
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI;

	const waitForSentMessages = (
		targetCount: number,
		timeoutMs = 2_000,
	): Promise<void> => {
		if (sentMessages.length >= targetCount) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = waiters.indexOf(entry);
				if (idx >= 0) {
					waiters.splice(idx, 1);
				}
				reject(
					new Error(
						`Timed out waiting for ${targetCount} sent messages (received ${sentMessages.length})`,
					),
				);
			}, timeoutMs);
			const entry = {
				targetCount,
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
			};
			waiters.push(entry);
		});
	};

	return { pi, tools, handlers, sentMessages, waitForSentMessages };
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

describe("vision background integration", () => {
	test("registers optional background and wait_seconds without minimum constraint", async () => {
		const tool = await startConfiguredTextOnlyTool();
		const schema = tool.parameters as unknown as {
			readonly additionalProperties: boolean;
			readonly required: readonly string[];
			readonly properties: Record<
				string,
				{ readonly type?: string; readonly minimum?: number }
			>;
		};

		expect(schema.additionalProperties).toBe(false);
		expect(schema.required).toEqual(["image_path", "prompt"]);
		expect(Object.keys(schema.properties)).toEqual([
			"image_path",
			"prompt",
			"background",
			"wait_seconds",
		]);
		expect(schema.properties["background"]?.type).toBe("boolean");
		expect(schema.properties["wait_seconds"]?.type).toBe("number");
		expect(schema.properties["wait_seconds"]?.minimum).toBeUndefined();
	});

	test("backgrounds immediately on background=true and delivers completed callback", async () => {
		const directory = await mkdtemp(join(tmpdir(), "vision-bg-"));
		const imagePath = `${"long-filename-".repeat(7)}test.png`;
		try {
			await writeFile(
				join(directory, imagePath),
				Buffer.from("iVBORw0KGgo=", "base64"),
			);
			const host = createBackgroundVisionPi();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();

			vision(host.pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async () => {
					await gate.promise;
					return {
						role: "assistant",
						content: [
							{ type: "text", text: "A red circle on white background" },
						],
						stopReason: "stop",
					} as never;
				},
			});
			await host.handlers.get("session_start")?.[0]?.(
				{} as never,
				context({ input: ["text"] }) as never,
			);
			const tool = host.tools[0];
			if (tool === undefined) {
				throw new Error("expected describe_image tool");
			}

			const immediate = await tool.execute(
				"vis-bg-1",
				{ image_path: imagePath, prompt: "Describe it", background: true },
				undefined,
				undefined,
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);

			expect(
				immediate.content
					.map((p) => (p.type === "text" ? p.text : ""))
					.join(""),
			).toContain("moved to background");
			expect(host.sentMessages).toHaveLength(0);

			gate.resolve();
			await host.waitForSentMessages(1);

			expect(host.sentMessages).toHaveLength(1);
			expect(host.sentMessages[0]?.message.customType).toBe(
				BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			);
			expect(host.sentMessages[0]?.message.details?.toolName).toBe(
				"describe_image",
			);
			expect(host.sentMessages[0]?.message.details?.status).toBe("completed");
			expect(host.sentMessages[0]?.message.details?.label).toBe(imagePath);
			expect(host.sentMessages[0]?.message.content).toContain(
				"A red circle on white background",
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("emits initial partial onUpdate, transitions on wait_seconds, and detaches caller signal", async () => {
		const directory = await mkdtemp(join(tmpdir(), "vision-wait-"));
		try {
			await writeFile(
				join(directory, "test.png"),
				Buffer.from("iVBORw0KGgo=", "base64"),
			);
			const host = createBackgroundVisionPi();
			const coordinator = getOrCreateBackgroundTaskCoordinator(host.pi);
			const gate = createDeferred<void>();
			const started = createDeferred<void>();
			let observedSignal: AbortSignal | undefined;

			vision(host.pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async (_m, _c, options) => {
					observedSignal = options?.signal;
					started.resolve();
					await gate.promise;
					return {
						role: "assistant",
						content: [{ type: "text", text: "timeout completed" }],
						stopReason: "stop",
					} as never;
				},
			});
			await host.handlers.get("session_start")?.[0]?.(
				{} as never,
				context({ input: ["text"] }) as never,
			);
			const tool = host.tools[0];
			if (tool === undefined) {
				throw new Error("expected describe_image tool");
			}
			const callerController = new AbortController();
			const updates: AgentToolResult<unknown>[] = [];

			const res = await tool.execute(
				"vis-wait-1",
				{ image_path: "test.png", prompt: "Describe", wait_seconds: 0.02 },
				callerController.signal,
				(partial) => updates.push(partial),
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);

			expect(updates.length).toBeGreaterThanOrEqual(1);
			expect(
				updates[0]?.content
					.map((p) => (p.type === "text" ? p.text : ""))
					.join(""),
			).toContain("Analyzing image...");
			expect(
				res.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
			).toContain("moved to background");

			await started.promise;
			callerController.abort();
			expect(observedSignal?.aborted).toBe(false);
			expect(coordinator.getActiveBackgroundCount()).toBe(1);

			gate.resolve();
			await host.waitForSentMessages(1);

			expect(host.sentMessages).toHaveLength(1);
			expect(host.sentMessages[0]?.message.details?.status).toBe("completed");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("marks image load, model, and config errors as failed in background", async () => {
		const directory = await mkdtemp(join(tmpdir(), "vision-err-"));
		try {
			await writeFile(
				join(directory, "test.png"),
				Buffer.from("iVBORw0KGgo=", "base64"),
			);
			const host = createBackgroundVisionPi();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			vision(host.pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async () => {
					throw new Error("vision provider down");
				},
			});
			await host.handlers.get("session_start")?.[0]?.(
				{} as never,
				context({ input: ["text"] }) as never,
			);
			const tool = host.tools[0];
			if (tool === undefined) {
				throw new Error("expected describe_image tool");
			}

			const missingStart = await tool.execute(
				"vis-missing",
				{ image_path: "missing.png", prompt: "Describe", background: true },
				undefined,
				undefined,
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);
			const modelErrStart = await tool.execute(
				"vis-model-err",
				{ image_path: "test.png", prompt: "Describe", background: true },
				undefined,
				undefined,
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);

			const extractTaskId = (result: AgentToolResult<unknown>): string => {
				const text = result.content
					.map((part) => (part.type === "text" ? part.text : ""))
					.join("\n");
				const match = BACKGROUND_TASK_ID_PATTERN.exec(text);
				if (match?.[1] === undefined) {
					throw new Error(`Expected task ID in start output: ${text}`);
				}
				return match[1];
			};
			const missingTaskId = extractTaskId(missingStart);
			const modelErrTaskId = extractTaskId(modelErrStart);

			await host.waitForSentMessages(2, 2_000);

			expect(host.sentMessages).toHaveLength(2);
			const missingMsg = host.sentMessages.find(
				(entry) => entry.message.details?.taskId === missingTaskId,
			);
			const modelErrMsg = host.sentMessages.find(
				(entry) => entry.message.details?.taskId === modelErrTaskId,
			);
			expect(missingMsg?.message.details?.status).toBe("failed");
			expect(missingMsg?.message.details?.error).toContain("not_found");
			expect(modelErrMsg?.message.details?.status).toBe("failed");
			expect(modelErrMsg?.message.details?.error).toContain(
				"vision provider down",
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("rethrows AbortError in foreground and aborts backgrounded call on Escape", async () => {
		const directory = await mkdtemp(join(tmpdir(), "vision-abort-"));
		try {
			await writeFile(
				join(directory, "test.png"),
				Buffer.from("iVBORw0KGgo=", "base64"),
			);

			// Foreground abort without coordinator
			const fgTool = await startConfiguredTextOnlyTool(async () => {
				throw new DOMException("aborted", "AbortError");
			});
			const fgController = new AbortController();
			fgController.abort();
			await expect(
				fgTool.execute(
					"vis-fg-abort",
					{ image_path: "test.png", prompt: "Describe" },
					fgController.signal,
					undefined,
					{ ...context({ input: ["text"] }), cwd: directory } as never,
				),
			).rejects.toThrow("aborted");

			// Background abort via coordinator
			const host = createBackgroundVisionPi();
			const coordinator = getOrCreateBackgroundTaskCoordinator(host.pi);
			const readyToAbort = createDeferred<void>();
			let abortedSeen = false;
			vision(host.pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async (_m, _c, options) =>
					new Promise((_, reject) => {
						options?.signal?.addEventListener(
							"abort",
							() => {
								abortedSeen = true;
								reject(new DOMException("aborted", "AbortError"));
							},
							{ once: true },
						);
						readyToAbort.resolve();
					}),
			});
			await host.handlers.get("session_start")?.[0]?.(
				{} as never,
				context({ input: ["text"] }) as never,
			);
			const tool = host.tools[0];
			if (tool === undefined) {
				throw new Error("expected describe_image tool");
			}
			await tool.execute(
				"vis-bg-abort",
				{ image_path: "test.png", prompt: "Describe", background: true },
				undefined,
				undefined,
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);
			await readyToAbort.promise;

			coordinator.handleAgentEnd(
				{
					type: "agent_end",
					messages: [{ role: "assistant", stopReason: "aborted" } as never],
				},
				{ signal: undefined } as unknown as ExtensionContext,
			);

			expect(abortedSeen).toBe(true);
			expect(host.sentMessages).toHaveLength(0);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("rejects negative wait_seconds, bypasses in child process and shows no shortcut hint", async () => {
		const directory = await mkdtemp(join(tmpdir(), "vision-bypass-"));
		try {
			await writeFile(
				join(directory, "test.png"),
				Buffer.from("iVBORw0KGgo=", "base64"),
			);
			const host = createBackgroundVisionPi();
			getOrCreateBackgroundTaskCoordinator(host.pi);
			vision(host.pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async () =>
					({
						role: "assistant",
						content: [{ type: "text", text: "child sync ok" }],
						stopReason: "stop",
					}) as never,
				env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
			});
			await host.handlers.get("session_start")?.[0]?.(
				{} as never,
				context({ input: ["text"] }) as never,
			);
			const tool = host.tools[0];
			if (tool === undefined) {
				throw new Error("expected describe_image tool");
			}
			const childProps = (
				tool.parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(childProps["background"]).toBeUndefined();
			expect(childProps["wait_seconds"]).toBeUndefined();

			await expect(
				tool.execute(
					"vis-bad-wait",
					{ image_path: "test.png", prompt: "Describe", wait_seconds: -1 },
					undefined,
					undefined,
					{ ...context({ input: ["text"] }), cwd: directory } as never,
				),
			).rejects.toThrow("Invalid wait_seconds");

			const syncResult = await tool.execute(
				"vis-child",
				{ image_path: "test.png", prompt: "Describe", background: true },
				undefined,
				undefined,
				{ ...context({ input: ["text"] }), cwd: directory } as never,
			);
			expect(syncResult.content).toEqual([
				{ type: "text", text: "child sync ok" },
			]);
			expect(host.sentMessages).toHaveLength(0);

			const theme = {
				fg: (_c: string, text: string) => text,
				bold: (text: string) => text,
			} as unknown as Theme;
			const childRender = tool
				.renderResult?.(
					{ content: [{ type: "text", text: "Analyzing..." }], details: {} },
					{ expanded: false, isPartial: true },
					theme,
					{ isError: false } as never,
				)
				.render(120)
				.join("\n");
			expect(childRender).not.toContain("press ctrl+b for background");

			// RPC omits package background parameters even when it has a UI context.
			const nonUiHost = createBackgroundVisionPi();
			getOrCreateBackgroundTaskCoordinator(nonUiHost.pi);
			vision(nonUiHost.pi, {
				readConfigFile: async () => configuredFile(),
				completeSimple: async () =>
					({
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						stopReason: "stop",
					}) as never,
			});
			await nonUiHost.handlers.get("session_start")?.[0]?.(
				{} as never,
				{ ...context({ input: ["text"] }), mode: "rpc" } as never,
			);
			const nonUiProps = (
				nonUiHost.tools[0]?.parameters as unknown as {
					readonly properties: Record<string, unknown>;
				}
			).properties;
			expect(nonUiProps["background"]).toBeUndefined();
			expect(nonUiProps["wait_seconds"]).toBeUndefined();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
