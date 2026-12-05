import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createEventBus,
	discoverAndLoadExtensions,
	ExtensionRunner,
	type ModelRegistry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { getOrCreateBackgroundTaskCoordinator } from "../../pi-package/shared/background-tasks/coordinator.ts";
import { createTempDir } from "../support/temp-dir.ts";

test("real Pi loader shares pending callback gating between isolated background-tools and notification modules", async () => {
	// Purpose: verify that Jiti-isolated extensions using the real Pi extension loader share callback pending state via pi.events.
	// Input and expected output: a background extension dispatches a callback before notification gate check in an isolated observer extension.
	// Edge case: Pi disables Jiti module cache, so module-local WeakMaps do not cross extension boundaries.
	// Dependencies: @earendil-works/pi-coding-agent discoverAndLoadExtensions and temporary observer extension files.
	const temporary = createTempDir("pi-gate-isolation-");
	const tempDir = temporary.path;
	const observerPath = join(tempDir, "gate-observer.ts");
	const dispatcherPath = join(tempDir, "gate-dispatcher.ts");
	const coordinatorSpec = JSON.stringify(
		join(
			process.cwd(),
			"pi-package",
			"shared",
			"background-tasks",
			"coordinator.ts",
		),
	);
	const outcomes: string[] = [];
	const outcomeKey = `__piGateIsolationOutcomes_${Math.random().toString(36).slice(2)}`;
	(globalThis as Record<string, unknown>)[outcomeKey] = outcomes;

	writeFileSync(
		dispatcherPath,
		[
			`import { getOrCreateBackgroundTaskCoordinator } from ${coordinatorSpec};`,
			"export default function dispatcher(pi) {",
			"  const coordinator = getOrCreateBackgroundTaskCoordinator(pi);",
			"  pi.events.on('test:dispatch-bg', () => {",
			"    const handle = coordinator.registerImmediateBackgroundTask({",
			"      toolCallId: 'iso-1',",
			"      toolName: 'bash',",
			"      label: 'iso task',",
			"      abortController: new AbortController(),",
			"    });",
			"    handle.settleBackground({ status: 'completed', durationMs: 5, content: 'done' });",
			"  });",
			"}",
		].join("\n"),
	);

	writeFileSync(
		observerPath,
		[
			`import { registerAsyncCompletionTracker, resetAsyncCompletionTracker, runCompletionNotificationGate, runSettledCompletionNotificationGate } from ${coordinatorSpec};`,
			"export default function observer(pi) {",
			"  let deferred = false;",
			"  pi.on('session_start', () => {",
			"    deferred = false;",
			"    resetAsyncCompletionTracker(pi);",
			"  });",
			"  pi.on('agent_start', () => {",
			"    deferred = false;",
			"  });",
			"  pi.on('agent_end', async (event, ctx) => {",
			"    deferred = false;",
			"    const res = await runCompletionNotificationGate({",
			"      pi,",
			"      ctx,",
			"      event,",
			"      isCompletedRun: true,",
			"      readConfig: async () => 'allowed',",
			"      onPendingCallbackDefer: () => { deferred = true; },",
			"    });",
			`    globalThis.${outcomeKey}.push(res ?? 'suppressed');`,
			"  });",
			"  pi.on('agent_settled', async (event, ctx) => {",
			"    const wasDeferred = deferred;",
			"    deferred = false;",
			"    const res = await runSettledCompletionNotificationGate({",
			"      pi,",
			"      ctx,",
			"      event,",
			"      isAllowedProcess: true,",
			"      hasDeferredNotification: wasDeferred,",
			"      readConfig: async () => 'settled-allowed',",
			"    });",
			"    if (res !== undefined) {",
			`      globalThis.${outcomeKey}.push(res);`,
			"    }",
			"  });",
			"  registerAsyncCompletionTracker(pi);",
			"}",
		].join("\n"),
	);

	try {
		const eventBus = createEventBus();
		const loaded = await discoverAndLoadExtensions(
			[dispatcherPath, observerPath],
			tempDir,
			tempDir,
			eventBus,
		);
		expect(loaded.errors).toEqual([]);

		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir,
			SessionManager.inMemory(tempDir),
			{ find: () => undefined } as unknown as ModelRegistry,
		);
		runner.bindCore(
			{
				sendMessage(): void {},
				sendUserMessage(): void {},
				appendEntry(): void {},
				appendUsage(): void {},
				setSessionName(): void {},
				getSessionName: () => undefined,
				setLabel(): void {},
				getActiveTools: () => [],
				getAllTools: () => [],
				getSettings: () => ({}) as never,
				setActiveTools(): void {},
				refreshTools(): void {},
				getCommands: () => [],
				setModel: async () => false,
				getThinkingLevel: () => "off",
				setThinkingLevel(): void {},
			},
			{
				getModel: () => undefined,
				getScopedModels: () => [],
				isIdle: () => true,
				isProjectTrusted: () => true,
				getSignal: () => undefined,
				abort(): void {},
				hasPendingMessages: () => false,
				shutdown(): void {},
				getContextUsage: () => undefined,
				compact(): void {},
				getSystemPrompt: () => "",
				getSystemPromptOptions: () => ({
					cwd: tempDir,
					selectedTools: [],
					contextFiles: [],
					skills: [],
				}),
				executeTool: async () => {
					throw new Error("unused");
				},
				getCallableTools: () => [],
			},
		);

		await runner.emit({ type: "session_start" } as never);
		await runner.emit({ type: "agent_start" });
		await runner.emit({
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: "go" }],
				timestamp: 1,
			},
		});
		eventBus.emit("test:dispatch-bg", undefined);
		await runner.emit({
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "stop" }],
		} as never);

		expect(outcomes).toEqual(["suppressed"]);

		await runner.emit({
			type: "message_start",
			message: {
				role: "custom",
				customType: "background-task-result",
			},
		} as never);
		await runner.emit({
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "stop" }],
		} as never);

		expect(outcomes).toEqual(["suppressed", "allowed"]);

		// Simulate Alt+Up dequeue: callback dispatched, user dequeues it before message_start, run settles without abort.
		await runner.emit({ type: "agent_start" });
		await runner.emit({
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: "dequeue test" }],
				timestamp: 2,
			},
		});
		eventBus.emit("test:dispatch-bg", undefined);
		await runner.emit({
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "stop" }],
		} as never);
		await runner.emit({
			type: "agent_settled",
			aborted: false,
		} as never);

		await runner.emit({ type: "agent_start" });
		await runner.emit({
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "stop" }],
		} as never);

		expect(outcomes).toEqual([
			"suppressed",
			"allowed",
			"suppressed",
			"settled-allowed",
			"allowed",
		]);
		// Ensure compiler keeps coordinator import referenced for type parity.
		expect(typeof getOrCreateBackgroundTaskCoordinator).toBe("function");
	} finally {
		delete (globalThis as Record<string, unknown>)[outcomeKey];
		temporary.remove();
	}
});
