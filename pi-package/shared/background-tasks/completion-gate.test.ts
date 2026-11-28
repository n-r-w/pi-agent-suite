import { describe, expect, test } from "bun:test";
import {
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { BACKGROUND_TASK_RESULT_CUSTOM_TYPE } from "./contracts.ts";
import { runCompletionNotificationGate } from "./coordinator.ts";

type CompletionGateModule = typeof import("./completion-gate.ts");

function createExtensionApiStub(events: ExtensionAPI["events"]): ExtensionAPI {
	const handlers = new Map<string, Array<(event: unknown) => void>>();
	return {
		events,
		on(eventName: string, handler: (event: unknown) => void): void {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
		},
		emitLifecycle(eventName: string, event: unknown): void {
			for (const handler of handlers.get(eventName) ?? []) {
				handler(event);
			}
		},
	} as unknown as ExtensionAPI;
}

describe("completion-gate cross-module isolation", () => {
	test("shares callback queue state across isolated module instances sharing pi.events", async () => {
		const moduleA = (await import(
			`./completion-gate.ts?isolated=${Math.random().toString(36)}`
		)) as CompletionGateModule;
		const moduleB = (await import(
			`./completion-gate.ts?isolated=${Math.random().toString(36)}`
		)) as CompletionGateModule;

		const events = createEventBus();
		const piA = createExtensionApiStub(events) as ExtensionAPI & {
			emitLifecycle(eventName: string, event: unknown): void;
		};
		const piB = createExtensionApiStub(events) as ExtensionAPI & {
			emitLifecycle(eventName: string, event: unknown): void;
		};

		moduleA.registerAsyncCompletionTracker(piA);
		moduleB.registerAsyncCompletionTracker(piB);

		piA.emitLifecycle("agent_start", {});
		piB.emitLifecycle("agent_start", {});
		piA.emitLifecycle("message_start", {
			message: { role: "user", content: "start" },
		});
		piB.emitLifecycle("message_start", {
			message: { role: "user", content: "start" },
		});

		const epochBefore = moduleB.getAsyncCallbackEpoch(piB);
		moduleA.notifyAsyncCallbackDispatched(piA, "followUp", {});
		moduleA.notifyAsyncCallbackDispatched(piA, "followUp", {});

		expect(moduleB.getAsyncCallbackEpoch(piB)).toBeGreaterThan(epochBefore);
		expect(moduleB.hasPendingCallbackTurn(piB)).toBe(true);

		const callbackOne = {
			role: "custom",
			customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
		};
		const callbackTwo = {
			role: "custom",
			customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
		};

		piA.emitLifecycle("message_start", { message: callbackOne });
		piB.emitLifecycle("message_start", { message: callbackOne });
		expect(moduleB.hasPendingCallbackTurn(piB)).toBe(true);

		piA.emitLifecycle("message_start", { message: callbackTwo });
		piB.emitLifecycle("message_start", { message: callbackTwo });
		expect(moduleB.hasPendingCallbackTurn(piB)).toBe(false);

		moduleA.notifyAsyncCallbackDispatched(piA, "followUp", {});
		expect(moduleB.hasPendingCallbackTurn(piB)).toBe(true);
		moduleB.resetAsyncCompletionTracker(piB);
		expect(moduleA.hasPendingCallbackTurn(piA)).toBe(false);
	});

	test("discarding a session releases its next-prompt completion notification", async () => {
		const gate = await import("./completion-gate.ts");
		const pi = createExtensionApiStub(createEventBus());
		gate.deliverAsyncCallback(
			pi,
			{
				customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				content: "result",
				display: true,
				details: {},
			},
			"nextTurn",
			() => true,
		);
		expect(gate.hasPendingCallbackTurn(pi)).toBe(true);
		gate.discardBufferedAsyncCallbacks(pi);
		expect(gate.hasPendingCallbackTurn(pi)).toBe(false);
	});

	test("resets pending callback count on aborted agent_end even after message_start has been observed", async () => {
		const gateModule = (await import(
			`./completion-gate.ts?isolated=${Math.random().toString(36)}`
		)) as CompletionGateModule;
		const events = createEventBus();
		const pi = createExtensionApiStub(events) as ExtensionAPI & {
			emitLifecycle(eventName: string, event: unknown): void;
		};

		gateModule.registerAsyncCompletionTracker(pi);
		pi.emitLifecycle("agent_start", {});
		pi.emitLifecycle("message_start", {
			message: { role: "user", content: "hi" },
		});

		gateModule.notifyAsyncCallbackDispatched(pi, "followUp", {});
		expect(gateModule.hasPendingCallbackTurn(pi)).toBe(true);

		// Simulate Escape / abort clearing queued follow-ups before callback turn starts.
		gateModule.recordAgentEndState(pi, {
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "aborted" }],
		});

		expect(gateModule.hasPendingCallbackTurn(pi)).toBe(false);

		const allowed = await runCompletionNotificationGate({
			pi,
			ctx: {},
			event: {
				type: "agent_end",
				messages: [{ role: "assistant", stopReason: "stop" }],
			},
			isCompletedRun: true,
			readConfig: async () => "notified",
		});
		expect(allowed).toBe("notified");
	});

	test("preserves queued callback across aborted agent_settled only when preserveOnAbort is true and clears on discard", async () => {
		const gateModule = (await import(
			`./completion-gate.ts?isolated=${Math.random().toString(36)}`
		)) as CompletionGateModule;
		const events = createEventBus();
		const sent: Array<{ message: unknown; options: unknown }> = [];
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx?: unknown) => void>
		>();
		let idle = false;
		const pi = {
			events,
			on(
				eventName: string,
				handler: (event: unknown, ctx?: unknown) => void,
			): void {
				const list = handlers.get(eventName) ?? [];
				list.push(handler);
				handlers.set(eventName, list);
			},
			sendMessage(message: unknown, options: unknown): void {
				sent.push({ message, options });
			},
		} as unknown as ExtensionAPI;
		const emit = (eventName: string, event: unknown, ctx?: unknown): void => {
			for (const handler of handlers.get(eventName) ?? []) {
				handler(event, ctx);
			}
		};

		gateModule.registerAsyncCompletionTracker(pi);
		emit("before_agent_start", {}, { isIdle: () => idle });
		emit("agent_start", {});

		const preservedDetails = { taskId: "bg-preserve" };
		const suppressedDetails = { taskId: "bg-suppress" };

		gateModule.deliverAsyncCallback(
			pi,
			{
				customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				content: "preserved result",
				display: true,
				details: preservedDetails,
			},
			"steer",
			{ canDeliver: () => true, preserveOnAbort: true },
		);
		gateModule.deliverAsyncCallback(
			pi,
			{
				customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				content: "suppressed result",
				display: true,
				details: suppressedDetails,
			},
			"steer",
			() => true,
		);
		expect(sent).toHaveLength(2);

		// Simulate Escape clearing the queue before agent_settled({ aborted: true }).
		emit("agent_settled", { type: "agent_settled", aborted: true });
		idle = true;

		// Next user prompt fires before_agent_start -> only preserveOnAbort callback is re-queued for nextTurn.
		emit("before_agent_start", {}, { isIdle: () => idle });
		expect(sent).toHaveLength(3);
		expect(sent[2]).toEqual({
			message: {
				customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				content: "preserved result",
				display: true,
				details: preservedDetails,
			},
			options: { triggerTurn: false, deliverAs: "nextTurn" },
		});

		// Subsequent prompt does not re-send it again.
		emit("before_agent_start", {}, { isIdle: () => idle });
		expect(sent).toHaveLength(3);

		// Session shutdown / start discards preserved queued callbacks.
		idle = false;
		emit("before_agent_start", {}, { isIdle: () => idle });
		emit("agent_start", {});
		gateModule.deliverAsyncCallback(
			pi,
			{
				customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
				content: "discarded result",
				display: true,
				details: { taskId: "bg-discard" },
			},
			"steer",
			{ canDeliver: () => true, preserveOnAbort: true },
		);
		emit("agent_settled", { type: "agent_settled", aborted: true });
		gateModule.discardBufferedAsyncCallbacks(pi);
		emit("before_agent_start", {}, { isIdle: () => true });
		expect(sent).toHaveLength(4);
	});
});
