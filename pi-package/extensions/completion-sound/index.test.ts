import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL } from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import {
	CHILD_AGENT_PROCESS_ENV,
	CHILD_AGENT_PROCESS_ENV_VALUE,
} from "../../shared/child-agent-environment.ts";
import completionSound from "./index.ts";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const AGENT_SUITE_DIR_ENV = "PI_AGENT_SUITE_DIR";

interface RegisteredHandler {
	readonly eventName: string;
	readonly handler: unknown;
}

interface ExtensionApiFake extends ExtensionAPI {
	readonly handlers: RegisteredHandler[];
}

interface PlaybackCall {
	readonly command: string;
	readonly args: readonly string[];
}

interface AssistantMessageFake {
	readonly role: "assistant";
	readonly stopReason: "stop" | "length" | "toolUse" | "error" | "aborted";
}

interface AgentEndEventFake {
	readonly type: "agent_end";
	readonly messages: readonly AssistantMessageFake[];
}

function createAgentEndEvent(
	stopReason: AssistantMessageFake["stopReason"] = "stop",
): AgentEndEventFake {
	return {
		type: "agent_end",
		messages: [{ role: "assistant", stopReason }],
	};
}

function createExtensionApiFake(
	events?: ExtensionAPI["events"],
): ExtensionApiFake {
	const handlers: RegisteredHandler[] = [];

	return {
		handlers,
		events,
		sendMessage(): void {},
		on(eventName: string, handler: unknown): void {
			handlers.push({ eventName, handler });
		},
	} as unknown as ExtensionApiFake;
}

function getRegisteredHandler(
	pi: ExtensionApiFake,
	eventName: string,
): (event: unknown, ctx: unknown) => Promise<void> | void {
	const handlers = pi.handlers.filter(
		(registered) => registered.eventName === eventName,
	);
	if (handlers.length === 0) {
		throw new Error(`expected ${eventName} handler to be registered`);
	}
	return async (event, ctx) => {
		for (const { handler } of handlers) {
			if (typeof handler !== "function") {
				throw new Error(`expected ${eventName} handler to be a function`);
			}
			await handler(event, ctx);
		}
	};
}

async function withIsolatedAgentDir<T>(
	action: (agentDir: string) => Promise<T>,
): Promise<T> {
	const previousAgentDir = process.env[AGENT_DIR_ENV];
	const previousAgentSuiteDir = process.env[AGENT_SUITE_DIR_ENV];
	const agentDir = await mkdtemp(join(tmpdir(), "pi-completion-sound-"));

	process.env[AGENT_DIR_ENV] = agentDir;
	delete process.env[AGENT_SUITE_DIR_ENV];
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
		await rm(agentDir, { recursive: true, force: true });
	}
}

describe("completion-sound async work gating", () => {
	test("skips playback while a background task is active and plays once it finishes", async () => {
		await withIsolatedAgentDir(async () => {
			const events = createEventBus();
			const pi = createExtensionApiFake(events);
			const playCalls: PlaybackCall[] = [];
			const coordinator = getOrCreateBackgroundTaskCoordinator(pi);

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			const handle = coordinator.registerImmediateBackgroundTask({
				toolCallId: "call-1",
				toolName: "bash",
				label: "sleep 1",
				abortController: new AbortController(),
			});

			const onAgentEnd = getRegisteredHandler(pi, "agent_end");
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toEqual([]);

			handle.settleBackground({
				status: "completed",
				durationMs: 100,
				content: "done",
			});

			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toHaveLength(1);
		});
	});

	test("skips playback while active subagents are running and plays once subagent count returns to 0", async () => {
		await withIsolatedAgentDir(async () => {
			const events = createEventBus();
			const pi = createExtensionApiFake(events);
			const playCalls: PlaybackCall[] = [];
			let activeSubagents = 1;

			events.on(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, (data: unknown) => {
				if (typeof data === "object" && data !== null && "count" in data) {
					(data as { count: number }).count = activeSubagents;
				}
			});

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			const onAgentEnd = getRegisteredHandler(pi, "agent_end");
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toEqual([]);

			activeSubagents = 0;
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toHaveLength(1);
		});
	});

	// Failed, cancelled, and child completions are ineligible without any active work.
	test("still skips playback on aborted, error, and child runs when async work count is 0", async () => {
		await withIsolatedAgentDir(async () => {
			// Arrange
			const events = createEventBus();
			const pi = createExtensionApiFake(events);
			const playCalls: PlaybackCall[] = [];

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			const childPi = createExtensionApiFake(createEventBus());
			completionSound(childPi, {
				env: { [CHILD_AGENT_PROCESS_ENV]: CHILD_AGENT_PROCESS_ENV_VALUE },
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});
			const rpc = { mode: "rpc" };

			// Act
			const onAgentEnd = getRegisteredHandler(pi, "agent_end");
			await onAgentEnd(createAgentEndEvent("aborted"), {});
			await onAgentEnd(createAgentEndEvent("error"), {});
			await getRegisteredHandler(childPi, "agent_end")(
				createAgentEndEvent("stop"),
				rpc,
			);
			await getRegisteredHandler(childPi, "agent_settled")(
				{ type: "agent_settled", aborted: false },
				rpc,
			);

			// Assert
			expect(playCalls).toEqual([]);
		});
	});

	// A provisional RPC answer is silent regardless of how its continuation ends.
	test.each([
		"stop",
		"error",
	] as const)("announces an RPC continuation ending in %s only if it settles successfully", async (finalStopReason) => {
		await withIsolatedAgentDir(async () => {
			// Arrange
			const pi = createExtensionApiFake(createEventBus());
			const playCalls: PlaybackCall[] = [];
			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});
			const ctx = { mode: "rpc" };
			const start = getRegisteredHandler(pi, "agent_start");
			const end = getRegisteredHandler(pi, "agent_end");
			const settle = getRegisteredHandler(pi, "agent_settled");

			// Act
			await start({ type: "agent_start" }, ctx);
			await end(createAgentEndEvent(), ctx);
			const afterProvisional = playCalls.length;
			await start({ type: "agent_start" }, ctx);
			await end(createAgentEndEvent(finalStopReason), ctx);
			const beforeSettlement = playCalls.length;
			await settle({ type: "agent_settled", aborted: false }, ctx);

			// Assert
			expect([afterProvisional, beforeSettlement, playCalls.length]).toEqual([
				0,
				0,
				finalStopReason === "stop" ? 1 : 0,
			]);
		});
	});

	// An abort after a successful low-level reply is silent; recovery is a separate run.
	test("announces only successful recovery settlement after an RPC abort", async () => {
		await withIsolatedAgentDir(async () => {
			// Arrange
			const pi = createExtensionApiFake(createEventBus());
			const playCalls: PlaybackCall[] = [];
			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});
			const ctx = { mode: "rpc" };
			const start = getRegisteredHandler(pi, "agent_start");
			const end = getRegisteredHandler(pi, "agent_end");
			const settle = getRegisteredHandler(pi, "agent_settled");

			// Act
			await start({ type: "agent_start" }, ctx);
			await end(createAgentEndEvent(), ctx);
			await settle({ type: "agent_settled", aborted: true }, ctx);
			const afterAbort = playCalls.length;
			await start({ type: "agent_start" }, ctx);
			await end(createAgentEndEvent(), ctx);
			const beforeRecoverySettlement = playCalls.length;
			await settle({ type: "agent_settled", aborted: false }, ctx);

			// Assert
			expect([afterAbort, beforeRecoverySettlement, playCalls.length]).toEqual([
				0, 0, 1,
			]);
		});
	});

	test("works safely when pi.events is omitted", async () => {
		await withIsolatedAgentDir(async () => {
			const pi = createExtensionApiFake(undefined);
			const playCalls: PlaybackCall[] = [];

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			await getRegisteredHandler(pi, "agent_end")(
				createAgentEndEvent("stop"),
				{},
			);
			expect(playCalls).toHaveLength(1);
		});
	});

	test("suppresses double playback when the last background task finishes during agent_end before Turn 2", async () => {
		await withIsolatedAgentDir(async () => {
			const events = createEventBus();
			const pi = createExtensionApiFake(events);
			const playCalls: PlaybackCall[] = [];
			const coordinator = getOrCreateBackgroundTaskCoordinator(pi);

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			// Simulated Turn 1: agent_start -> background task registered -> task finishes while an earlier agent_end handler runs before completion-sound.
			const onAgentStart = getRegisteredHandler(pi, "agent_start");
			const onAgentEnd = getRegisteredHandler(pi, "agent_end");
			await onAgentStart({}, {});
			const handle = coordinator.registerImmediateBackgroundTask({
				toolCallId: "race-1",
				toolName: "bash",
				label: "sleep 1",
				abortController: new AbortController(),
			});
			handle.settleBackground({
				status: "completed",
				durationMs: 10,
				content: "done",
			});

			// Turn 1's agent_end sees activeCount=0, yet callback follow-up turn has not run yet -> must NOT play yet.
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toEqual([]);

			// Pi runs Turn 2 for the queued callback (message_start + agent_end).
			await getRegisteredHandler(pi, "message_start")(
				{
					type: "message_start",
					message: {
						role: "custom",
						customType: "background-task-result",
					},
				},
				{},
			);
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toHaveLength(1);
		});
	});

	test("tracks multiple queued callbacks across intervening agent_start until every callback turn consumes its message", async () => {
		await withIsolatedAgentDir(async () => {
			const events = createEventBus();
			const pi = createExtensionApiFake(events);
			const playCalls: PlaybackCall[] = [];
			const coordinator = getOrCreateBackgroundTaskCoordinator(pi);

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			const onAgentStart = getRegisteredHandler(pi, "agent_start");
			const onMessageStart = getRegisteredHandler(pi, "message_start");
			const onAgentEnd = getRegisteredHandler(pi, "agent_end");

			// Normal Turn 1 observes message_start for the initial prompt.
			await onAgentStart({}, {});
			await onMessageStart(
				{ type: "message_start", message: { role: "user", content: "hi" } },
				{},
			);

			const h1 = coordinator.registerImmediateBackgroundTask({
				toolCallId: "q-1",
				toolName: "bash",
				label: "job 1",
				abortController: new AbortController(),
			});
			const h2 = coordinator.registerImmediateBackgroundTask({
				toolCallId: "q-2",
				toolName: "bash",
				label: "job 2",
				abortController: new AbortController(),
			});
			h1.settleBackground({ status: "completed", durationMs: 5, content: "1" });
			h2.settleBackground({ status: "completed", durationMs: 6, content: "2" });

			// Intervening user turn starts and finishes before callbacks are delivered: must NOT notify yet.
			await onAgentStart({}, {});
			await onMessageStart(
				{
					type: "message_start",
					message: { role: "user", content: "status?" },
				},
				{},
			);
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toEqual([]);

			// First callback delivered; second callback still queued: must NOT notify yet.
			await onMessageStart(
				{
					type: "message_start",
					message: { role: "custom", customType: "background-task-result" },
				},
				{},
			);
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toEqual([]);

			// Second callback delivered: now play ONCE.
			await onMessageStart(
				{
					type: "message_start",
					message: { role: "custom", customType: "background-task-result" },
				},
				{},
			);
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toHaveLength(1);
		});
	});

	test("notifies on current and next completed run when Alt+Up dequeues a pending callback before agent_settled", async () => {
		await withIsolatedAgentDir(async () => {
			const events = createEventBus();
			const pi = createExtensionApiFake(events);
			const playCalls: PlaybackCall[] = [];
			const coordinator = getOrCreateBackgroundTaskCoordinator(pi);

			completionSound(pi, {
				env: {},
				platform: "darwin",
				play(command, args) {
					playCalls.push({ command, args });
				},
			});

			const onAgentStart = getRegisteredHandler(pi, "agent_start");
			const onMessageStart = getRegisteredHandler(pi, "message_start");
			const onAgentEnd = getRegisteredHandler(pi, "agent_end");
			const onAgentSettled = getRegisteredHandler(pi, "agent_settled");

			// Turn 1 starts and observes user message_start, then background task finishes and queues callback.
			await onAgentStart({}, {});
			await onMessageStart(
				{ type: "message_start", message: { role: "user", content: "run" } },
				{},
			);
			const handle = coordinator.registerImmediateBackgroundTask({
				toolCallId: "dequeue-1",
				toolName: "bash",
				label: "sleep",
				abortController: new AbortController(),
			});
			handle.settleBackground({
				status: "completed",
				durationMs: 10,
				content: "done",
			});

			// User presses Alt+Up (dequeue) before Turn 1 finishes: no message_start(custom) occurs, so agent_end defers, then agent_settled settles without abort -> notifies for current turn.
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toEqual([]);

			await onAgentSettled({ type: "agent_settled", aborted: false }, {});
			expect(playCalls).toHaveLength(1);

			// Subsequent normal turn must also notify cleanly.
			await onAgentStart({}, {});
			await onMessageStart(
				{ type: "message_start", message: { role: "user", content: "next" } },
				{},
			);
			await onAgentEnd(createAgentEndEvent("stop"), {});
			expect(playCalls).toHaveLength(2);
		});
	});
});
