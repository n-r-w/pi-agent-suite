import { describe, expect, test } from "bun:test";
import { pathToFileURL } from "node:url";
import {
	type AgentEndEvent,
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_BACKGROUND_TASKS_CONFIG } from "./config.ts";
import {
	type BackgroundCoordinatorSnapshot,
	RUN_SUBAGENT_ABORT_CHANNEL,
	RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL,
	RUN_SUBAGENT_LIST_CHANNEL,
} from "./contracts.ts";
import type * as CoordinatorModule from "./coordinator.ts";
import {
	abortActiveSubagents,
	getActiveAsyncWorkCount,
	getActiveBackgroundTaskCount,
	getActiveSubagentCount,
	getBackgroundTaskCoordinator,
	getOrCreateBackgroundTaskCoordinator,
	listActiveSubagents,
} from "./coordinator.ts";

interface SentMessageRecord {
	readonly message: unknown;
	readonly options: unknown;
}

function createFakePi(events = createEventBus()): {
	readonly pi: ExtensionAPI;
	readonly sentMessages: SentMessageRecord[];
	readonly events: ReturnType<typeof createEventBus>;
} {
	const sentMessages: SentMessageRecord[] = [];
	const pi = {
		events,
		sendMessage(message: unknown, options?: unknown): void {
			sentMessages.push({ message, options });
		},
	} as unknown as ExtensionAPI;
	return { pi, sentMessages, events };
}

function createAgentEndEvent(
	stopReason: "stop" | "toolUse" | "aborted" | "error",
): AgentEndEvent {
	return {
		type: "agent_end",
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: "done" }],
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

async function importIsolatedCoordinatorModule(
	isolateId: string,
): Promise<typeof CoordinatorModule> {
	const moduleUrl = pathToFileURL(
		`${process.cwd()}/pi-package/shared/background-tasks/coordinator.ts`,
	).href;
	return (await import(
		`${moduleUrl}?coordinator-test=${isolateId}-${Date.now()}`
	)) as typeof CoordinatorModule;
}

describe("background-tasks coordinator", () => {
	test("shares one coordinator across isolated module instances via pi.events and isolates distinct pi objects", async () => {
		const { pi: piA } = createFakePi();
		const { pi: piB } = createFakePi();
		const moduleA = await importIsolatedCoordinatorModule("a");
		const moduleB = await importIsolatedCoordinatorModule("b");

		expect(moduleA.getBackgroundTaskCoordinator(piA)).toBeUndefined();
		expect(moduleB.getBackgroundTaskCoordinator(piA)).toBeUndefined();

		const createdA = moduleA.getOrCreateBackgroundTaskCoordinator(piA);
		const lookedUpB = moduleB.getBackgroundTaskCoordinator(piA);
		const lookedUpOrCreatedB =
			moduleB.getOrCreateBackgroundTaskCoordinator(piA);
		const distinctB = moduleB.getOrCreateBackgroundTaskCoordinator(piB);

		expect(lookedUpB).toBe(createdA);
		expect(lookedUpOrCreatedB).toBe(createdA);
		expect(distinctB).not.toBe(createdA);
	});

	test("queries active background task count, subagent count, and falls back safely when events are missing", () => {
		const minimalPi = {} as unknown as ExtensionAPI;
		expect(getActiveBackgroundTaskCount(minimalPi)).toBe(0);
		expect(getActiveSubagentCount(minimalPi)).toBe(0);
		expect(getActiveAsyncWorkCount(minimalPi)).toBe(0);

		const { pi, events } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
		events.on(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, (data: unknown) => {
			(data as { count: number }).count = 2;
		});

		const fgHandle = coordinator.registerForegroundTask({
			toolCallId: "call-fg",
			toolName: "bash",
			label: "sleep 5",
			abortController: new AbortController(),
			onBackgroundRequested: () => {},
		});
		const bgHandle = coordinator.registerImmediateBackgroundTask({
			toolCallId: "call-bg",
			toolName: "bash",
			label: "sleep 10",
			abortController: new AbortController(),
		});

		// Foreground tasks do not count as active background tasks.
		expect(coordinator.getActiveForegroundCount()).toBe(1);
		expect(coordinator.getActiveBackgroundCount()).toBe(1);
		expect(getActiveBackgroundTaskCount(pi)).toBe(1);
		expect(getActiveSubagentCount(pi)).toBe(2);
		expect(getActiveAsyncWorkCount(pi)).toBe(3);

		fgHandle.completeForeground();
		bgHandle.settleBackground({
			status: "completed",
			durationMs: 10,
			content: "ok",
		});
		expect(getActiveBackgroundTaskCount(pi)).toBe(0);
		expect(getActiveAsyncWorkCount(pi)).toBe(2);
	});

	test("tracks foreground-to-background transitions, manual triggers, and snapshot subscriptions", () => {
		let tick = 100;
		const { pi } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			now: () => tick,
			createTaskId: () => "bg-1",
		});

		const snapshots: BackgroundCoordinatorSnapshot[] = [];
		const unsubscribe = coordinator.subscribe((snapshot) => {
			snapshots.push(snapshot);
		});

		let manualRequested = false;
		const handle = coordinator.registerForegroundTask({
			toolCallId: "call-1",
			toolName: "bash",
			label: "npm test",
			abortController: new AbortController(),
			onBackgroundRequested: () => {
				manualRequested = true;
				handle.moveToBackground("manual");
			},
		});

		expect(coordinator.hasForegroundBackgroundableTasks()).toBe(true);
		tick = 250;
		const moved = coordinator.backgroundActiveForegroundTasks();
		expect(moved).toBe(1);
		expect(manualRequested).toBe(true);
		expect(coordinator.hasForegroundBackgroundableTasks()).toBe(false);
		expect(coordinator.backgroundActiveForegroundTasks()).toBe(0);

		tick = 400;
		handle.settleBackground({
			status: "completed",
			durationMs: 300,
			content: "passed",
			summary: "all good",
		});

		unsubscribe();
		expect(
			snapshots.map((s) => [s.foregroundCount, s.backgroundCount]),
		).toEqual([
			[1, 0],
			[0, 1],
			[0, 0],
		]);
	});

	test("buffers callbacks during compaction and flushes in FIFO order on compact end", () => {
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi, {
			config: {
				...DEFAULT_BACKGROUND_TASKS_CONFIG,
				deliverAs: "steer",
			},
		});

		const task1 = coordinator.registerImmediateBackgroundTask({
			toolCallId: "c1",
			toolName: "bash",
			label: "cmd 1",
			abortController: new AbortController(),
		});
		const task2 = coordinator.registerImmediateBackgroundTask({
			toolCallId: "c2",
			toolName: "bash",
			label: "cmd 2",
			abortController: new AbortController(),
		});

		coordinator.handleSessionBeforeCompact();
		task1.settleBackground({
			status: "completed",
			durationMs: 50,
			content: "first result",
		});
		// Active count must drop immediately even while delivery is buffered.
		expect(coordinator.getActiveBackgroundCount()).toBe(1);
		expect(sentMessages).toHaveLength(0);

		task2.settleBackground({
			status: "failed",
			durationMs: 60,
			content: "second error",
			error: "exit 1",
		});
		expect(coordinator.getActiveBackgroundCount()).toBe(0);
		expect(sentMessages).toHaveLength(0);

		coordinator.handleSessionCompactEnd();
		expect(sentMessages).toHaveLength(2);
		expect(sentMessages[0]?.options).toEqual({
			triggerTurn: true,
			deliverAs: "steer",
		});
		expect((sentMessages[0]?.message as { content: string }).content).toBe(
			"first result",
		);
		expect((sentMessages[1]?.message as { content: string }).content).toBe(
			"second error",
		);
	});

	test("aborts background tasks and suppresses callbacks on aborted agent_end when abortOnEscape is true", () => {
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
		const ac1 = new AbortController();
		const handle = coordinator.registerImmediateBackgroundTask({
			toolCallId: "c1",
			toolName: "bash",
			label: "long cmd",
			abortController: ac1,
		});

		// Normal agent_end keeps background task alive.
		coordinator.handleAgentEnd(createAgentEndEvent("stop"), {
			signal: undefined,
		});
		expect(ac1.signal.aborted).toBe(false);
		expect(coordinator.getActiveBackgroundCount()).toBe(1);

		// Aborted agent_end aborts task and suppresses stale callback.
		coordinator.handleAgentEnd(createAgentEndEvent("aborted"), {
			signal: undefined,
		});
		expect(ac1.signal.aborted).toBe(true);
		expect(coordinator.getActiveBackgroundCount()).toBe(0);

		handle.settleBackground({
			status: "aborted",
			durationMs: 100,
			content: "aborted",
		});
		expect(sentMessages).toHaveLength(0);

		// Also checks ctx.signal?.aborted === true and abortOnEscape: false.
		coordinator.setConfig({
			...DEFAULT_BACKGROUND_TASKS_CONFIG,
			abortOnEscape: false,
		});
		const ac2 = new AbortController();
		coordinator.registerImmediateBackgroundTask({
			toolCallId: "c2",
			toolName: "bash",
			label: "keep running",
			abortController: ac2,
		});
		const ctxAbort = new AbortController();
		ctxAbort.abort();
		coordinator.handleAgentEnd(createAgentEndEvent("stop"), {
			signal: ctxAbort.signal,
		});
		expect(ac2.signal.aborted).toBe(false);
		expect(coordinator.getActiveBackgroundCount()).toBe(1);
	});

	test("cleans up tasks, buffered callbacks, event listeners, and marks stale on session_shutdown", () => {
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
		const ac = new AbortController();
		const handle = coordinator.registerImmediateBackgroundTask({
			toolCallId: "c1",
			toolName: "bash",
			label: "cmd",
			abortController: ac,
		});

		coordinator.handleSessionBeforeCompact();
		coordinator.handleSessionShutdown();

		expect(ac.signal.aborted).toBe(true);
		expect(coordinator.getActiveBackgroundCount()).toBe(0);
		expect(getBackgroundTaskCoordinator(pi)).toBeUndefined();

		// Late settlement or compact end after shutdown must not emit messages.
		handle.settleBackground({
			status: "completed",
			durationMs: 10,
			content: "late",
		});
		coordinator.handleSessionCompactEnd();
		expect(sentMessages).toHaveLength(0);

		// Next session gets a fresh coordinator.
		const fresh = getOrCreateBackgroundTaskCoordinator(pi);
		expect(fresh).not.toBe(coordinator);
	});

	test("abortTask stops one targeted task and suppresses its callback while leaving others alive, and abortAll stops remaining tasks", () => {
		const { pi, sentMessages } = createFakePi();
		const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
		const ac1 = new AbortController();
		const ac2 = new AbortController();
		const acFg = new AbortController();
		coordinator.registerForegroundTask({
			toolCallId: "fg-1",
			toolName: "bash",
			label: "foreground cmd",
			abortController: acFg,
			onBackgroundRequested: () => false,
		});
		const h1 = coordinator.registerImmediateBackgroundTask({
			toolCallId: "c1",
			toolName: "bash",
			label: "cmd1",
			abortController: ac1,
		});
		const h2 = coordinator.registerImmediateBackgroundTask({
			toolCallId: "c2",
			toolName: "bash",
			label: "cmd2",
			abortController: ac2,
		});

		expect(coordinator.abortTask("fg-1")).toBe(false);
		expect(acFg.signal.aborted).toBe(false);
		expect(coordinator.abortTask("missing-id")).toBe(false);
		expect(coordinator.abortTask(h1.taskId)).toBe(true);
		expect(ac1.signal.aborted).toBe(true);
		expect(ac2.signal.aborted).toBe(false);
		expect(coordinator.getActiveBackgroundCount()).toBe(1);

		h1.settleBackground({
			status: "aborted",
			durationMs: 5,
			content: "aborted-1",
		});
		expect(sentMessages).toHaveLength(0);

		expect(coordinator.abortAll()).toBe(1);
		expect(ac2.signal.aborted).toBe(true);
		expect(acFg.signal.aborted).toBe(false);
		expect(coordinator.getActiveBackgroundCount()).toBe(0);
		expect(coordinator.getActiveForegroundCount()).toBe(1);
		h2.settleBackground({
			status: "aborted",
			durationMs: 10,
			content: "aborted-2",
		});
		expect(sentMessages).toHaveLength(0);
	});

	test("listActiveSubagents and abortActiveSubagents bridge over pi.events safely", async () => {
		const { pi } = createFakePi();
		expect(listActiveSubagents(pi)).toEqual([]);
		expect(await abortActiveSubagents(pi, { sessionId: 1 })).toEqual({
			kind: "not_found",
			stoppedSessionIds: [],
		});

		pi.events.on(RUN_SUBAGENT_LIST_CHANNEL, (data: unknown) => {
			if (typeof data === "object" && data !== null && "sessions" in data) {
				(data as { sessions: unknown[] }).sessions.push({
					sessionId: 2,
					invocationId: "inv-2",
					agentId: "SubAgentCoder",
					taskName: "Build feature",
					startedAtMs: 1_000,
				});
			}
		});
		const abortSlots: Array<{ sessionId?: number; invocationId?: string }> = [];
		pi.events.on(RUN_SUBAGENT_ABORT_CHANNEL, (data: unknown) => {
			if (typeof data === "object" && data !== null && "promise" in data) {
				const slot = data as {
					sessionId?: number;
					invocationId?: string;
					promise?: Promise<unknown>;
				};
				abortSlots.push({
					...(slot.sessionId === undefined
						? {}
						: { sessionId: slot.sessionId }),
					...(slot.invocationId === undefined
						? {}
						: { invocationId: slot.invocationId }),
				});
				slot.promise = Promise.resolve({
					kind: slot.sessionId === 2 ? "stopped" : "not_found",
					stoppedSessionIds: slot.sessionId === 2 ? [2] : [],
				});
			}
		});

		expect(listActiveSubagents(pi)).toEqual([
			{
				sessionId: 2,
				invocationId: "inv-2",
				agentId: "SubAgentCoder",
				taskName: "Build feature",
				startedAtMs: 1_000,
			},
		]);
		expect(
			await abortActiveSubagents(pi, { sessionId: 2, invocationId: "inv-2" }),
		).toEqual({
			kind: "stopped",
			stoppedSessionIds: [2],
		});
		expect(abortSlots).toEqual([{ sessionId: 2, invocationId: "inv-2" }]);
	});
});
