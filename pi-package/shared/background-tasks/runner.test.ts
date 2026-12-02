import { describe, expect, test } from "bun:test";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { CHILD_AGENT_PROCESS_ENV } from "../child-agent-environment.ts";
import { DEFAULT_BACKGROUND_TASKS_CONFIG } from "./config.ts";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
} from "./contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "./coordinator.ts";
import { runWithBackgroundSupport } from "./runner.ts";

interface FakeTimerEntry {
	readonly id: number;
	readonly handler: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

function createFakeTimers(): {
	readonly now: () => number;
	readonly setTimer: (
		handler: () => void,
		delayMs: number,
	) => ReturnType<typeof setTimeout>;
	readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
	readonly advanceTo: (targetMs: number) => void;
	readonly entries: FakeTimerEntry[];
} {
	let currentMs = 1_000;
	let nextId = 1;
	const entries: FakeTimerEntry[] = [];
	return {
		now: () => currentMs,
		setTimer: (handler, delayMs) => {
			const entry: FakeTimerEntry = {
				id: nextId,
				handler,
				delayMs,
				cleared: false,
			};
			nextId += 1;
			entries.push(entry);
			return entry as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer: (timer) => {
			const entry = timer as unknown as FakeTimerEntry;
			entry.cleared = true;
		},
		advanceTo: (targetMs) => {
			currentMs = targetMs;
		},
		entries,
	};
}

function createFakePi(): {
	readonly pi: ExtensionAPI;
	readonly sentMessages: Array<{
		readonly message: {
			readonly customType: string;
			readonly content: string;
			readonly display: boolean;
			readonly details: BackgroundTaskResultDetails;
		};
		readonly options: unknown;
	}>;
} {
	const events = createEventBus();
	const sentMessages: Array<{
		readonly message: {
			readonly customType: string;
			readonly content: string;
			readonly display: boolean;
			readonly details: BackgroundTaskResultDetails;
		};
		readonly options: unknown;
	}> = [];
	const pi = {
		events,
		sendMessage(message: unknown, options?: unknown): void {
			sentMessages.push({
				message: message as {
					readonly customType: string;
					readonly content: string;
					readonly display: boolean;
					readonly details: BackgroundTaskResultDetails;
				},
				options,
			});
		},
	} as unknown as ExtensionAPI;
	return { pi, sentMessages };
}

function createDeferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
	readonly reject: (error: unknown) => void;
} {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("background-tasks runner", () => {
	test("bypasses backgrounding in child agent process, when coordinator is missing, when disabled, or when pre-aborted", async () => {
		const { pi, sentMessages } = createFakePi();
		const callerSignal = new AbortController().signal;

		// 1. Missing coordinator
		const noCoord = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "c0",
			toolName: "bash",
			label: "echo hi",
			signal: callerSignal,
			onUpdate: undefined,
			background: true,
			env: {},
			executeTask: async (taskSignal) => {
				expect(taskSignal).toBe(callerSignal);
				return {
					content: [{ type: "text", text: "sync" }],
					details: undefined,
				};
			},
		});
		expect(noCoord.content[0]).toEqual({ type: "text", text: "sync" });

		// 2. Child agent process bypasses even when coordinator exists
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
		const childRes = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: false, mode: "print", signal: undefined },
			toolCallId: "c1",
			toolName: "bash",
			label: "echo child",
			signal: callerSignal,
			onUpdate: undefined,
			background: true,
			env: { [CHILD_AGENT_PROCESS_ENV]: "1" },
			executeTask: async (taskSignal) => {
				expect(taskSignal).toBe(callerSignal);
				return {
					content: [{ type: "text", text: "child-sync" }],
					details: undefined,
				};
			},
		});
		expect(childRes.content[0]).toEqual({ type: "text", text: "child-sync" });
		expect(coordinator.getActiveBackgroundCount()).toBe(0);

		// 3. Disabled tool bypasses
		coordinator.setConfig({
			...DEFAULT_BACKGROUND_TASKS_CONFIG,
			tools: { bash: { enabled: false } },
		});
		const disabledRes = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "c2",
			toolName: "bash",
			label: "echo disabled",
			signal: undefined,
			onUpdate: undefined,
			background: true,
			env: {},
			executeTask: async () => ({
				content: [{ type: "text", text: "disabled-sync" }],
				details: undefined,
			}),
		});
		expect(disabledRes.content[0]).toEqual({
			type: "text",
			text: "disabled-sync",
		});

		// 4. Pre-aborted incoming signal bypasses
		coordinator.setConfig(DEFAULT_BACKGROUND_TASKS_CONFIG);
		const abortedController = new AbortController();
		abortedController.abort();
		const preAbortedRes = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "c3",
			toolName: "bash",
			label: "echo aborted",
			signal: abortedController.signal,
			onUpdate: undefined,
			background: true,
			env: {},
			executeTask: async (taskSignal) => {
				expect(taskSignal.aborted).toBe(true);
				return {
					content: [{ type: "text", text: "pre-aborted" }],
					details: undefined,
				};
			},
		});
		expect(preAbortedRes.content[0]).toEqual({
			type: "text",
			text: "pre-aborted",
		});
		expect(sentMessages).toHaveLength(0);
	});

	test("completes fast foreground task, forwards updates, clears wait timer, and handles foreground errors/aborts", async () => {
		const timers = createFakeTimers();
		const { pi, sentMessages } = createFakePi();
		getOrCreateBackgroundTaskCoordinator(pi, { now: timers.now });

		const seenUpdates: string[] = [];
		const callerAbort = new AbortController();
		const result = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "fast-1",
			toolName: "bash",
			label: "echo ok",
			signal: callerAbort.signal,
			onUpdate: (partial) => {
				const textPart = partial.content[0];
				if (textPart?.type === "text") {
					seenUpdates.push(textPart.text);
				}
			},
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: async (_taskSignal, update) => {
				update({
					content: [{ type: "text", text: "partial" }],
					details: undefined,
				});
				return {
					content: [{ type: "text", text: "final" }],
					details: undefined,
				};
			},
		});

		expect(result.content[0]).toEqual({ type: "text", text: "final" });
		expect(seenUpdates).toEqual(["partial"]);
		expect(timers.entries[0]?.delayMs).toBe(30_000);
		expect(timers.entries[0]?.cleared).toBe(true);
		expect(sentMessages).toHaveLength(0);

		// Foreground rejection rethrows and cleans up timer.
		await expect(
			runWithBackgroundSupport({
				pi,
				ctx: { hasUI: true, mode: "tui", signal: undefined },
				toolCallId: "fast-err",
				toolName: "bash",
				label: "fail",
				signal: undefined,
				onUpdate: undefined,
				env: {},
				now: timers.now,
				setTimer: timers.setTimer,
				clearTimer: timers.clearTimer,
				executeTask: async () => {
					throw new Error("boom");
				},
			}),
		).rejects.toThrow("boom");
		expect(timers.entries[1]?.cleared).toBe(true);

		// Foreground abort propagates to taskSignal.
		const fgAbort = new AbortController();
		let observedAborted = false;
		const deferred = createDeferred<AgentToolResult<undefined>>();
		const pending = runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "fast-abort",
			toolName: "bash",
			label: "sleep",
			signal: fgAbort.signal,
			onUpdate: undefined,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: (taskSignal) => {
				taskSignal.addEventListener("abort", () => {
					observedAborted = true;
					deferred.reject(new Error("aborted"));
				});
				return deferred.promise;
			},
		});
		fgAbort.abort();
		await expect(pending).rejects.toThrow("aborted");
		expect(observedAborted).toBe(true);
		expect(sentMessages).toHaveLength(0);
	});

	test("moves task to background after waitSeconds timeout, detaches caller signal, ignores late updates, and sends callback", async () => {
		const timers = createFakeTimers();
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			now: timers.now,
			createTaskId: () => "bg-timeout",
		});

		const deferred = createDeferred<AgentToolResult<{ exit: number }>>();
		const callerAbort = new AbortController();
		const foregroundUpdates: string[] = [];
		let capturedTaskSignal: AbortSignal | undefined;
		let capturedUpdate:
			| ((partial: AgentToolResult<{ exit: number }>) => void)
			| undefined;

		const fgPromise = runWithBackgroundSupport<{ exit: number }>({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "to-1",
			toolName: "bash",
			label: "long build",
			signal: callerAbort.signal,
			onUpdate: (partial) => {
				const first = partial.content[0];
				if (first?.type === "text") {
					foregroundUpdates.push(first.text);
				}
			},
			waitSeconds: 5,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: (taskSignal, update) => {
				capturedTaskSignal = taskSignal;
				capturedUpdate = update;
				update({
					content: [{ type: "text", text: "step 1" }],
					details: { exit: -1 },
				});
				return deferred.promise;
			},
			formatBackgroundResult: (info) => ({
				content: [
					{
						type: "text",
						text: `bg:${info.taskId}:${info.reason}:${info.elapsedMs}`,
					},
				],
				details: { exit: -1 },
			}),
			formatCallbackMessage: (outcome) => ({
				content: `cb:${outcome.status}:${outcome.taskId}`,
				summary: `summary:${outcome.status}`,
			}),
		});

		expect(timers.entries[0]?.delayMs).toBe(5_000);
		timers.advanceTo(6_000);
		timers.entries[0]?.handler();

		const bgStartResult = await fgPromise;
		expect(bgStartResult.content[0]).toEqual({
			type: "text",
			text: "bg:bg-timeout:timeout:5000",
		});
		expect(coordinator.getActiveBackgroundCount()).toBe(1);

		// Aborting caller signal AFTER background transition must NOT abort taskSignal.
		callerAbort.abort();
		expect(capturedTaskSignal?.aborted).toBe(false);

		// Late partial updates after background transition must NOT reach foreground onUpdate.
		capturedUpdate?.({
			content: [{ type: "text", text: "step 2" }],
			details: { exit: -1 },
		});
		expect(foregroundUpdates).toEqual(["step 1"]);

		// Resolve background task later -> callback sent.
		timers.advanceTo(11_000);
		deferred.resolve({
			content: [{ type: "text", text: "done" }],
			details: { exit: 0 },
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(coordinator.getActiveBackgroundCount()).toBe(0);
		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0]?.message).toEqual({
			customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			content: "cb:completed:bg-timeout",
			display: true,
			details: {
				taskId: "bg-timeout",
				toolName: "bash",
				label: "long build",
				status: "completed",
				durationMs: 10_000,
				summary: "summary:completed",
			},
		});
	});

	test("supports immediate background launch (background: true and waitSeconds: 0) and failed outcomes", async () => {
		const timers = createFakeTimers();
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			now: timers.now,
		});

		const d1 = createDeferred<AgentToolResult<undefined>>();
		const r1 = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "imm-1",
			toolName: "bash",
			label: "cmd1",
			signal: undefined,
			onUpdate: undefined,
			background: true,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: () => d1.promise,
			formatBackgroundResult: (info) => ({
				content: [{ type: "text", text: `${info.taskId}:${info.reason}` }],
				details: undefined,
			}),
		});
		expect(r1.content[0]).toEqual({ type: "text", text: "bg-1:explicit" });

		const d2 = createDeferred<AgentToolResult<undefined>>();
		const r2 = await runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "imm-2",
			toolName: "bash",
			label: "cmd2",
			signal: undefined,
			onUpdate: undefined,
			waitSeconds: 0,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: () => d2.promise,
			formatBackgroundResult: (info) => ({
				content: [{ type: "text", text: `${info.taskId}:${info.reason}` }],
				details: undefined,
			}),
		});
		expect(r2.content[0]).toEqual({ type: "text", text: "bg-2:explicit" });
		expect(coordinator.getActiveBackgroundCount()).toBe(2);

		// Task 1 resolves with isError: true -> failed callback.
		d1.resolve({
			content: [{ type: "text", text: "exit code 2" }],
			details: undefined,
			isError: true,
		});
		// Task 2 rejects -> failed callback.
		d2.reject(new Error("spawn failed"));
		await Promise.resolve();
		await Promise.resolve();

		expect(coordinator.getActiveBackgroundCount()).toBe(0);
		expect(sentMessages).toHaveLength(2);
		expect(sentMessages[0]?.message.details.status).toBe("failed");
		expect(sentMessages[0]?.message.details.error).toBe("exit code 2");
		expect(sentMessages[1]?.message.details.status).toBe("failed");
		expect(sentMessages[1]?.message.details.error).toBe("spawn failed");
	});

	test("supports waitTimeoutSeconds: 0 (no auto-timeout) with manual Ctrl+B transition preserving partial output", async () => {
		const timers = createFakeTimers();
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			now: timers.now,
			config: {
				...DEFAULT_BACKGROUND_TASKS_CONFIG,
				waitTimeoutSeconds: 0,
			},
		});

		const deferred = createDeferred<AgentToolResult<undefined>>();
		const fgPromise = runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "manual-1",
			toolName: "bash",
			label: "watch",
			signal: undefined,
			onUpdate: undefined,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: (_sig, update) => {
				update({
					content: [{ type: "text", text: "line 1\nline 2" }],
					details: undefined,
				});
				return deferred.promise;
			},
			formatBackgroundResult: (info) => {
				const last = info.lastPartialResult?.content[0];
				const partialText = last?.type === "text" ? last.text : "";
				return {
					content: [{ type: "text", text: `${info.reason}:${partialText}` }],
					details: undefined,
				};
			},
		});

		// No auto-timeout timer was armed when waitTimeoutSeconds === 0.
		expect(timers.entries).toHaveLength(0);
		expect(coordinator.hasForegroundBackgroundableTasks()).toBe(true);

		const moved = coordinator.backgroundActiveForegroundTasks();
		expect(moved).toBe(1);

		const res = await fgPromise;
		expect(res.content[0]).toEqual({
			type: "text",
			text: "manual:line 1\nline 2",
		});

		deferred.resolve({
			content: [{ type: "text", text: "done" }],
			details: undefined,
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0]?.message.details.status).toBe("completed");
	});

	test("does not transition to background when wait_seconds or manual trigger fires after caller signal abort during async cleanup", async () => {
		const timers = createFakeTimers();
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			now: timers.now,
		});

		const callerAbort = new AbortController();
		const cleanupGate = createDeferred<void>();
		let taskSignalAborted = false;

		const fgPromise = runWithBackgroundSupport({
			pi,
			ctx: { hasUI: true, mode: "tui", signal: undefined },
			toolCallId: "abort-race-1",
			toolName: "bash",
			label: "cleanup",
			signal: callerAbort.signal,
			onUpdate: undefined,
			waitSeconds: 0.02,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: async (taskSignal) => {
				await new Promise<void>((resolve) => {
					taskSignal.addEventListener(
						"abort",
						() => {
							taskSignalAborted = true;
							resolve();
						},
						{ once: true },
					);
				});
				await cleanupGate.promise;
				throw new DOMException("aborted during cleanup", "AbortError");
			},
		});

		// Caller aborts before the wait_seconds timer fires while executeTask is still cleaning up.
		callerAbort.abort(new DOMException("cancelled", "AbortError"));
		expect(taskSignalAborted).toBe(true);

		// Timer becomes due and manual backgrounding is attempted before cleanup completes.
		timers.advanceTo(1_025);
		for (const entry of timers.entries) {
			if (!entry.cleared) {
				entry.handler();
			}
		}
		expect(coordinator.backgroundActiveForegroundTasks()).toBe(0);

		cleanupGate.reject(
			new DOMException("aborted during cleanup", "AbortError"),
		);
		await expect(fgPromise).rejects.toThrow("aborted during cleanup");
		expect(coordinator.getActiveBackgroundCount()).toBe(0);
		expect(sentMessages).toHaveLength(0);
	});

	test.each([
		{ mode: "print", hasUI: false },
		{ mode: "rpc", hasUI: true },
	] as const)("keeps execution synchronous in $mode and rejects explicit background or wait_seconds", async (context) => {
		const timers = createFakeTimers();
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			now: timers.now,
		});
		coordinator.setConfig({
			...DEFAULT_BACKGROUND_TASKS_CONFIG,
			waitTimeoutSeconds: 0.01,
		});

		await expect(
			runWithBackgroundSupport({
				pi,
				ctx: { ...context, signal: undefined },
				toolCallId: "p-reject-bg",
				toolName: "bash",
				label: "echo nope",
				signal: undefined,
				onUpdate: undefined,
				background: true,
				env: {},
				executeTask: async () => ({
					content: [{ type: "text", text: "should not run" }],
					details: undefined,
				}),
			}),
		).rejects.toThrow("non-interactive");

		await expect(
			runWithBackgroundSupport({
				pi,
				ctx: { ...context, signal: undefined },
				toolCallId: "p-reject-wait",
				toolName: "bash",
				label: "echo nope",
				signal: undefined,
				onUpdate: undefined,
				waitSeconds: 5,
				env: {},
				executeTask: async () => ({
					content: [{ type: "text", text: "should not run" }],
					details: undefined,
				}),
			}),
		).rejects.toThrow("non-interactive");

		const syncGate = createDeferred<AgentToolResult<undefined>>();
		const syncPromise = runWithBackgroundSupport({
			pi,
			ctx: { ...context, signal: undefined },
			toolCallId: "p-sync",
			toolName: "bash",
			label: "slow sync",
			signal: undefined,
			onUpdate: undefined,
			env: {},
			now: timers.now,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			executeTask: () => syncGate.promise,
		});
		// Timeout timers must not background a non-interactive run.
		expect(timers.entries).toHaveLength(0);
		expect(coordinator.getActiveBackgroundCount()).toBe(0);

		syncGate.resolve({
			content: [{ type: "text", text: "sync-finished" }],
			details: undefined,
		});
		const syncResult = await syncPromise;
		expect(syncResult.content[0]).toEqual({
			type: "text",
			text: "sync-finished",
		});
		expect(sentMessages).toHaveLength(0);
	});
});
