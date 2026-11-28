import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbortedAgentRun } from "../agent-end-state.ts";
import { isCompactionInterruptionActive } from "../compaction-trigger-protocol.ts";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundDeliverAs,
} from "./contracts.ts";

const SUBAGENTS_FEEDBACK_CUSTOM_TYPE = "subagents-feedback";

/**
 * Event bus channel used to share one mutable tracker state reference across
 * Pi's per-extension ExtensionAPI wrappers and Jiti-isolated module instances.
 */
const ASYNC_COMPLETION_TRACKER_STATE_CHANNEL =
	"pi-agent-suite:completion-tracker:state";

interface QueuedCallbackEntry {
	readonly retry: () => void;
	readonly preserveOnAbort: boolean;
}

interface AsyncCompletionTrackerState {
	epoch: number;
	trackerRegistered: boolean;
	hasSeenAgentStart: boolean;
	hasObservedMessageStart: boolean;
	pendingCallbackCount: number;
	readonly pendingNextTurnCallbacks: Set<object>;
	readonly queuedCallbacks: Map<object, QueuedCallbackEntry>;
	readonly onNextPrompt: Array<() => void>;
	isIdle: (() => boolean) | undefined;
	awaitingNextTurnAfterCallback: boolean;
	readonly processedCallbackMessages: WeakSet<object>;
	runSignal: AbortSignal | undefined;
	compaction: { readonly signal: AbortSignal | undefined } | undefined;
	readonly bufferedCallbacks: Array<(wakeAgent: boolean) => void>;
}

interface TrackerStateQuerySlot {
	state: AsyncCompletionTrackerState | undefined;
}

const trackerByBus = new WeakMap<object, AsyncCompletionTrackerState>();

function getBusKey(pi: ExtensionAPI): object {
	const events = (pi as { readonly events?: unknown }).events;
	return typeof events === "object" && events !== null ? events : pi;
}

function isTrackerState(value: unknown): value is AsyncCompletionTrackerState {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const record = value as Partial<AsyncCompletionTrackerState>;
	return (
		typeof record.epoch === "number" &&
		typeof record.trackerRegistered === "boolean" &&
		typeof record.hasSeenAgentStart === "boolean" &&
		typeof record.hasObservedMessageStart === "boolean" &&
		typeof record.pendingCallbackCount === "number" &&
		record.pendingNextTurnCallbacks instanceof Set &&
		record.queuedCallbacks instanceof Map &&
		Array.isArray(record.onNextPrompt) &&
		typeof record.awaitingNextTurnAfterCallback === "boolean" &&
		record.processedCallbackMessages instanceof WeakSet &&
		"compaction" in record &&
		"runSignal" in record &&
		Array.isArray(record.bufferedCallbacks)
	);
}

function isTrackerStateSlot(data: unknown): data is TrackerStateQuerySlot {
	return typeof data === "object" && data !== null && "state" in data;
}

function hasEventEmitter(pi: ExtensionAPI): pi is ExtensionAPI & {
	readonly events: Pick<ExtensionAPI["events"], "emit">;
} {
	return (
		typeof (pi as { readonly events?: { readonly emit?: unknown } })?.events
			?.emit === "function"
	);
}

function hasEventSubscriber(pi: ExtensionAPI): pi is ExtensionAPI & {
	readonly events: Pick<ExtensionAPI["events"], "on">;
} {
	return (
		typeof (pi as { readonly events?: { readonly on?: unknown } })?.events
			?.on === "function"
	);
}

function createInitialTrackerState(): AsyncCompletionTrackerState {
	return {
		epoch: 0,
		trackerRegistered: false,
		hasSeenAgentStart: false,
		hasObservedMessageStart: false,
		pendingCallbackCount: 0,
		pendingNextTurnCallbacks: new Set<object>(),
		queuedCallbacks: new Map(),
		onNextPrompt: [],
		isIdle: undefined,
		awaitingNextTurnAfterCallback: false,
		processedCallbackMessages: new WeakSet<object>(),
		runSignal: undefined,
		compaction: undefined,
		bufferedCallbacks: [],
	};
}

function getOrCreateTrackerState(
	pi: ExtensionAPI,
): AsyncCompletionTrackerState {
	const key = getBusKey(pi);
	const existing = trackerByBus.get(key);
	if (existing !== undefined) {
		return existing;
	}

	if (hasEventEmitter(pi)) {
		const slot: TrackerStateQuerySlot = { state: undefined };
		pi.events.emit(ASYNC_COMPLETION_TRACKER_STATE_CHANNEL, slot);
		if (isTrackerState(slot.state)) {
			trackerByBus.set(key, slot.state);
			return slot.state;
		}
	}

	const created = createInitialTrackerState();
	trackerByBus.set(key, created);
	if (hasEventSubscriber(pi)) {
		pi.events.on(ASYNC_COMPLETION_TRACKER_STATE_CHANNEL, (data: unknown) => {
			if (isTrackerStateSlot(data) && data.state === undefined) {
				data.state = created;
			}
		});
	}
	return created;
}

/** Records that an agent run started so pending async callbacks defer current-turn notifications. */
export function recordAgentStart(pi: ExtensionAPI): void {
	const state = getOrCreateTrackerState(pi);
	state.hasSeenAgentStart = true;
	if (!state.hasObservedMessageStart) {
		state.awaitingNextTurnAfterCallback = false;
		state.pendingCallbackCount = 0;
	}
}

/** Clears pending-callback deferral once the callback custom message starts entering the turn. */
export function recordMessageStart(pi: ExtensionAPI, event: unknown): void {
	const state = getOrCreateTrackerState(pi);
	state.hasObservedMessageStart = true;
	const message = (
		event as {
			readonly message?: {
				readonly role?: unknown;
				readonly customType?: unknown;
				readonly details?: unknown;
			};
		}
	)?.message;
	if (
		typeof message === "object" &&
		message !== null &&
		message.role === "custom" &&
		(message.customType === BACKGROUND_TASK_RESULT_CUSTOM_TYPE ||
			message.customType === SUBAGENTS_FEEDBACK_CUSTOM_TYPE)
	) {
		if (state.processedCallbackMessages.has(message)) {
			return;
		}
		state.processedCallbackMessages.add(message);
		// Pi preserves the callback details object when it builds the queued message.
		if (typeof message.details === "object" && message.details !== null) {
			state.queuedCallbacks.delete(message.details);
			if (state.pendingNextTurnCallbacks.delete(message.details)) {
				return;
			}
		}
		state.pendingCallbackCount = Math.max(0, state.pendingCallbackCount - 1);
		state.awaitingNextTurnAfterCallback = false;
	}
}

/** Clears callback deferral when an aborted agent run stops queued follow-ups. */
export function recordAgentEndState(
	pi: ExtensionAPI,
	event: unknown,
	ctx?: unknown,
): void {
	const abortedBySignal =
		typeof ctx === "object" &&
		ctx !== null &&
		(ctx as { readonly signal?: { readonly aborted?: unknown } }).signal
			?.aborted === true;
	const abortedByEvent =
		typeof event === "object" &&
		event !== null &&
		"messages" in event &&
		isAbortedAgentRun(event as Parameters<typeof isAbortedAgentRun>[0]);
	if (abortedByEvent || abortedBySignal) {
		const state = getOrCreateTrackerState(pi);
		state.awaitingNextTurnAfterCallback = false;
		state.pendingCallbackCount = 0;
	}
}

/** Clears automatic continuations once Pi settles a run, leaving its next-prompt queue alone. */
export function recordAgentSettled(pi: ExtensionAPI): void {
	const state = getOrCreateTrackerState(pi);
	state.awaitingNextTurnAfterCallback = false;
	state.pendingCallbackCount = 0;
}

/** Resets per-session callback tracking state at session start or shutdown. */
export function resetAsyncCompletionTracker(pi: ExtensionAPI): void {
	const state = getOrCreateTrackerState(pi);
	state.hasSeenAgentStart = false;
	state.runSignal = undefined;
	state.hasObservedMessageStart = false;
	state.pendingCallbackCount = 0;
	state.pendingNextTurnCallbacks.clear();
	state.awaitingNextTurnAfterCallback = false;
}

/** Attaches turn/message lifecycle tracking once per shared session bus across isolated extensions. */
export function registerAsyncCompletionTracker(pi: ExtensionAPI): void {
	const state = getOrCreateTrackerState(pi);
	if (
		state.trackerRegistered ||
		typeof (pi as { readonly on?: unknown }).on !== "function"
	) {
		return;
	}
	state.trackerRegistered = true;

	pi.on("before_agent_start", (_event, ctx) => {
		state.isIdle = ctx.isIdle;
		for (const deliver of state.onNextPrompt.splice(0)) {
			deliver();
		}
	});
	pi.on("agent_start", (_event, ctx) => {
		state.runSignal = ctx?.signal;
		recordAgentStart(pi);
		flushBufferedAsyncCallbacks(pi);
	});
	pi.on("agent_settled", (event) => {
		state.runSignal = undefined;
		// At settlement Pi has drained the queues. A missing message_start means the queue was cleared.
		for (const entry of state.queuedCallbacks.values()) {
			if (!event.aborted || entry.preserveOnAbort) {
				state.onNextPrompt.push(entry.retry);
			}
		}
		state.queuedCallbacks.clear();
	});
	pi.on("message_start", (event) => {
		recordMessageStart(pi, event);
	});
}

/** Identifies cancellation before Pi reaches agent_end, except for automatic compaction. */
export function isRunCancellationActive(pi: ExtensionAPI): boolean {
	return (
		getOrCreateTrackerState(pi).runSignal?.aborted === true &&
		!isCompactionInterruptionActive(pi)
	);
}

/** Holds callbacks until compaction has finished so both producers share arrival order. */
export function beginAsyncCallbackBuffering(
	pi: ExtensionAPI,
	signal?: AbortSignal,
): void {
	getOrCreateTrackerState(pi).compaction = { signal };
}

/** Releases compaction buffering without restarting a session whose compaction was aborted. */
export function finishAsyncCallbackBuffering(
	pi: ExtensionAPI,
	aborted = false,
): void {
	const state = getOrCreateTrackerState(pi);
	const cancelled = aborted || state.compaction?.signal?.aborted === true;
	state.compaction = undefined;
	flushBufferedAsyncCallbacks(pi, !cancelled);
}

/** Drains callbacks after compaction or once the interrupted turn starts running again. */
export function flushBufferedAsyncCallbacks(
	pi: ExtensionAPI,
	wakeAgent = true,
): void {
	const state = getOrCreateTrackerState(pi);
	if (
		state.compaction !== undefined ||
		(state.bufferedCallbacks.length > 0 && isCompactionInterruptionActive(pi))
	) {
		return;
	}
	for (const send of state.bufferedCallbacks.splice(0)) {
		send(wakeAgent);
	}
}

/** Clears buffered results without sending them to a session that is ending. */
export function discardBufferedAsyncCallbacks(pi: ExtensionAPI): void {
	const state = getOrCreateTrackerState(pi);
	state.compaction = undefined;
	state.bufferedCallbacks.length = 0;
	state.queuedCallbacks.clear();
	state.onNextPrompt.length = 0;
	state.pendingNextTurnCallbacks.clear();
	state.isIdle = undefined;
}

/** Options controlling async callback delivery and abort preservation. */
export interface DeliverAsyncCallbackOptions {
	readonly canDeliver: () => boolean;
	readonly preserveOnAbort?: boolean;
}

/** Delivers a callback now or queues it behind callbacks already waiting for compaction. */
export function deliverAsyncCallback(
	pi: ExtensionAPI,
	message: Parameters<ExtensionAPI["sendMessage"]>[0] & {
		readonly details: object;
	},
	deliverAs: BackgroundDeliverAs,
	canDeliverOrOptions: (() => boolean) | DeliverAsyncCallbackOptions,
): void {
	const canDeliver =
		typeof canDeliverOrOptions === "function"
			? canDeliverOrOptions
			: canDeliverOrOptions.canDeliver;
	const preserveOnAbort =
		typeof canDeliverOrOptions === "function"
			? false
			: canDeliverOrOptions.preserveOnAbort === true;
	const state = getOrCreateTrackerState(pi);
	const send = (wakeAgent: boolean, mode = deliverAs): void => {
		if (!canDeliver()) {
			return;
		}
		if (wakeAgent || mode === "nextTurn") {
			notifyAsyncCallbackDispatched(pi, mode, message.details);
		}
		if (deliverAs === "nextTurn") {
			// Check ownership at the prompt, keeping tool results and child feedback in arrival order.
			state.onNextPrompt.push(() => {
				if (canDeliver()) {
					pi.sendMessage(message, { triggerTurn: wakeAgent, deliverAs: mode });
				} else {
					state.pendingNextTurnCallbacks.delete(message.details);
				}
			});
			return;
		}
		if (wakeAgent && mode !== "nextTurn" && state.isIdle?.() === false) {
			state.queuedCallbacks.set(message.details, {
				retry: () => send(false, "nextTurn"),
				preserveOnAbort,
			});
		}
		pi.sendMessage(message, { triggerTurn: wakeAgent, deliverAs: mode });
	};
	if (
		state.compaction !== undefined ||
		state.bufferedCallbacks.length > 0 ||
		isCompactionInterruptionActive(pi)
	) {
		state.bufferedCallbacks.push(send);
		return;
	}
	send(true);
}

/** Tracks a dispatched callback until Pi starts its message or clears its delivery queue. */
export function notifyAsyncCallbackDispatched(
	pi: ExtensionAPI,
	deliverAs: BackgroundDeliverAs,
	details: object,
): void {
	const state = getOrCreateTrackerState(pi);
	state.epoch += 1;
	if (deliverAs === "nextTurn") {
		state.pendingNextTurnCallbacks.add(details);
		return;
	}
	state.pendingCallbackCount += 1;
	if (state.hasSeenAgentStart) {
		state.awaitingNextTurnAfterCallback = true;
	}
}

/** Returns whether an async completion callback turn is still pending execution. */
export function hasPendingCallbackTurn(pi: ExtensionAPI): boolean {
	const state = getOrCreateTrackerState(pi);
	return (
		state.pendingNextTurnCallbacks.size > 0 ||
		(state.hasObservedMessageStart
			? state.pendingCallbackCount > 0
			: state.awaitingNextTurnAfterCallback)
	);
}

/** Returns the monotonic epoch incremented on async callback dispatches. */
export function getAsyncCallbackEpoch(pi: ExtensionAPI): number {
	return getOrCreateTrackerState(pi).epoch;
}

/** Returns whether Pi's ExtensionContext reports queued messages. */
export function hasContextPendingMessages(ctx: unknown): boolean {
	if (typeof ctx !== "object" || ctx === null) {
		return false;
	}
	const hasPending = (ctx as { readonly hasPendingMessages?: unknown })
		.hasPendingMessages;
	return typeof hasPending === "function" && hasPending.call(ctx) === true;
}
