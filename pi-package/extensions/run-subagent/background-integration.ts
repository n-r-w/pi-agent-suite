import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import {
	deliverAsyncCallback,
	isRunCancellationActive,
	registerAsyncCompletionTracker,
} from "../../shared/background-tasks/completion-gate";
import {
	DEFAULT_BACKGROUND_TASKS_CONFIG,
	MAX_TIMER_MILLISECONDS,
	MILLISECONDS_PER_SECOND,
} from "../../shared/background-tasks/config";
import {
	type BackgroundCoordinatorSnapshot,
	type BackgroundTaskCoordinator,
	type BackgroundTransitionReason,
	type ForegroundTaskHandle,
	RUN_SUBAGENT_ABORT_CHANNEL,
	RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL,
	RUN_SUBAGENT_LIST_CHANNEL,
	SESSION_SHUTDOWN_CHANNEL,
} from "../../shared/background-tasks/contracts";
import { getBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator";
import {
	allowsBackgroundTransition,
	extractResultText,
	runWithBackgroundSupport,
} from "../../shared/background-tasks/runner";
import { isInteractiveTuiSession } from "../../shared/background-tasks/session-mode";
import type { AgentOperationResponse } from "./agent-operation-wire";
import { readCancellationError } from "./cancellation-reason";
import type {
	SubagentNormalResult,
	SubagentQueryRequest,
	SubagentWaitRequest,
} from "./contracts";
import type { SubagentCoordinator } from "./coordinator";
import type { OwnerIdentity, SubagentFeedback } from "./domain";
import {
	createHistoryMessage,
	SUBAGENT_HISTORY_CUSTOM_TYPE,
} from "./persistence";
import type { SessionCatalogQuery } from "./session-catalog";

const WAIT_DETACH_MESSAGE = "Wait detached; subagents are still running.";

/** Controls live root feedback wakeup, compaction buffering, and shutdown suppression. */
export interface RootFeedbackDelivery {
	deliverLive(feedback: SubagentFeedback): void;
	dispose(): void;
	isDisposed(): boolean;
}

/** Shared wait-detach UI state tracked on the extension runtime. */
export interface WaitUiDetachState {
	readonly activeWaitDetachers: Set<() => void>;
	activeUiPromptDepth: number;
	pendingCtrlBConsume: boolean;
	inManualShortcutDispatch: boolean;
	terminalInputUnsubscribe: (() => void) | undefined;
}

/** Direct tool result returned when a root wait detaches without error. */
export interface DirectWaitToolResult {
	readonly kind: "direct";
	readonly toolResult: AgentToolResult<unknown>;
}

/** Sentinel error used internally to cancel an admitted wait on background detach. */
class WaitBackgroundDetachError extends Error {
	public constructor() {
		super("subagent_wait detached to background");
		this.name = "WaitBackgroundDetachError";
	}
}

/** Creates a per-RootRuntime feedback delivery controller with compaction and stale guards. */
export function createRootFeedbackDelivery(
	pi: ExtensionAPI,
	isCurrentRuntime: () => boolean,
): RootFeedbackDelivery {
	let disposed = false;
	const isActive = (): boolean => !disposed && isCurrentRuntime();

	return {
		deliverLive(feedback: SubagentFeedback): void {
			if (!isActive() || isRunCancellationActive(pi)) {
				return;
			}
			const deliverAs =
				getBackgroundTaskCoordinator(pi)?.getConfig().deliverAs ??
				DEFAULT_BACKGROUND_TASKS_CONFIG.deliverAs;
			const built = createHistoryMessage(feedback);
			deliverAsyncCallback(
				pi,
				{
					customType: SUBAGENT_HISTORY_CUSTOM_TYPE,
					content: built.content,
					display: true,
					details: built.details,
				},
				deliverAs,
				isActive,
			);
		},
		dispose(): void {
			disposed = true;
		},
		isDisposed(): boolean {
			return disposed;
		},
	};
}

/** Subscribes a root coordinator to the shared active-subagent count query channel. */
export function subscribeActiveSubagentCount(
	pi: ExtensionAPI,
	coordinator: SubagentCoordinator,
	isDisposed: () => boolean,
): (() => void) | undefined {
	registerAsyncCompletionTracker(pi);
	if (typeof pi.events?.on !== "function") {
		return undefined;
	}
	return pi.events.on(RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL, (data: unknown) => {
		if (!isDisposed() && isActiveCountSlot(data)) {
			data.count = coordinator.getActiveCount();
		}
	});
}

/** Subscribes a root runtime to cross-extension subagent list, abort, and lifecycle channels. */
export function subscribeSubagentControlChannels(input: {
	readonly pi: ExtensionAPI;
	readonly coordinator: SubagentCoordinator;
	readonly catalog: SessionCatalogQuery;
	readonly owner: OwnerIdentity;
	readonly feedbackDelivery?: RootFeedbackDelivery | undefined;
	readonly isDisposed: () => boolean;
}): (() => void) | undefined {
	if (typeof input.pi.events?.on !== "function") {
		return undefined;
	}
	const unsubShutdown =
		input.feedbackDelivery === undefined
			? undefined
			: input.pi.events.on(SESSION_SHUTDOWN_CHANNEL, () => {
					input.feedbackDelivery?.dispose();
				});
	const unsubList = input.pi.events.on(
		RUN_SUBAGENT_LIST_CHANNEL,
		(data: unknown) => {
			if (input.isDisposed() || !isSubagentListSlot(data)) {
				return;
			}
			for (const session of input.catalog.list(input.owner)) {
				if (session.state !== "active") {
					continue;
				}
				data.sessions.push({
					sessionId: session.key.ownerLocalSessionId,
					invocationId: session.invocationId,
					agentId: session.agentId,
					taskName: session.taskName,
					startedAtMs: session.invocationMetadata.startedAtMs,
				});
			}
		},
	);
	const unsubAbort = input.pi.events.on(
		RUN_SUBAGENT_ABORT_CHANNEL,
		(data: unknown) => {
			if (input.isDisposed() || !isSubagentAbortSlot(data)) {
				return;
			}
			if (data.all === true) {
				data.promise = input.coordinator.abortAllSessions(input.owner);
				return;
			}
			if (typeof data.sessionId === "number") {
				const expectedInvocationId =
					typeof data.invocationId === "string" ? data.invocationId : undefined;
				data.promise = input.coordinator.abortSession(
					input.owner,
					data.sessionId,
					expectedInvocationId,
				);
			}
		},
	);
	return () => {
		unsubList();
		unsubAbort();
		unsubShutdown?.();
	};
}

function isSubagentListSlot(data: unknown): data is { sessions: unknown[] } {
	return (
		typeof data === "object" &&
		data !== null &&
		"sessions" in data &&
		Array.isArray((data as { readonly sessions?: unknown }).sessions)
	);
}

function isSubagentAbortSlot(data: unknown): data is {
	readonly sessionId?: unknown;
	readonly invocationId?: unknown;
	readonly all?: unknown;
	promise: unknown;
} {
	return typeof data === "object" && data !== null && "promise" in data;
}

function isActiveCountSlot(data: unknown): data is { count: number } {
	return (
		typeof data === "object" &&
		data !== null &&
		"count" in data &&
		typeof (data as { count: unknown }).count === "number"
	);
}

/** Attaches Ctrl+B terminal input handling for active root subagent_wait calls. */
export function attachWaitTerminalInput(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: WaitUiDetachState,
): void {
	disposeWaitTerminalInput(state);
	state.activeUiPromptDepth = 0;
	state.pendingCtrlBConsume = false;
	state.inManualShortcutDispatch = false;
	if (
		!isInteractiveTuiSession(ctx) ||
		typeof ctx.ui?.onTerminalInput !== "function"
	) {
		return;
	}
	state.terminalInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
		if (state.activeUiPromptDepth > 0 || isKeyRelease(data)) {
			return undefined;
		}
		const bgCoordinator = getBackgroundTaskCoordinator(pi);
		const shortcut =
			bgCoordinator?.getConfig().shortcut ??
			DEFAULT_BACKGROUND_TASKS_CONFIG.shortcut;
		if (!matchesKey(data, shortcut)) {
			return undefined;
		}
		if (state.pendingCtrlBConsume) {
			state.pendingCtrlBConsume = false;
			return { consume: true };
		}
		if (state.activeWaitDetachers.size === 0) {
			return undefined;
		}
		state.inManualShortcutDispatch = true;
		try {
			bgCoordinator?.backgroundActiveForegroundTasks();
			for (const detach of [...state.activeWaitDetachers]) {
				detach();
			}
			state.pendingCtrlBConsume = false;
		} finally {
			state.inManualShortcutDispatch = false;
		}
		return { consume: true };
	});
}

/** Unsubscribes any active Ctrl+B terminal input listener for wait detach. */
export function disposeWaitTerminalInput(state: WaitUiDetachState): void {
	state.terminalInputUnsubscribe?.();
	state.terminalInputUnsubscribe = undefined;
}

/** Wraps root subagent_query execution with shared background support. */
export function runQueryWithBackgroundSupport(params: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly toolCallId: string;
	readonly request: SubagentQueryRequest;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<unknown> | undefined;
	readonly runQuery: (
		taskSignal: AbortSignal,
	) => Promise<AgentToolResult<unknown>>;
}): Promise<AgentToolResult<unknown>> {
	const { pi, ctx, toolCallId, request, signal, onUpdate, runQuery } = params;
	return runWithBackgroundSupport({
		pi,
		ctx,
		toolCallId,
		toolName: "subagent_query",
		label: `subagent_query #${request.sessionId}`,
		signal,
		onUpdate,
		background: request.background,
		waitSeconds: request.wait_seconds,
		executeTask: (taskSignal) => runQuery(taskSignal),
		formatBackgroundResult: (info) => ({
			content: [
				{
					type: "text",
					text: JSON.stringify(
						info.reason === "explicit"
							? { taskId: info.taskId }
							: {
									backgrounded: true,
									taskId: info.taskId,
									sessionId: request.sessionId,
									reason: info.reason,
								},
					),
				},
			],
			details: {
				backgrounded: true,
				taskId: info.taskId,
				reason: info.reason,
				elapsedMs: info.elapsedMs,
			},
		}),
		formatCallbackMessage: (outcome) => {
			const header = `[background:${outcome.taskId}] subagent_query #${request.sessionId} ${outcome.status}`;
			if (outcome.status === "completed") {
				const answer =
					outcome.result === undefined ? "" : extractResultText(outcome.result);
				return {
					content: `${header}:\n${answer}`,
					...(answer.length > 0 ? { summary: answer } : {}),
				};
			}
			const errorText = outcome.error ?? "Unknown error";
			return {
				content: `${header}: ${errorText}`,
				summary: errorText,
			};
		},
	});
}

/** Executes a root subagent_wait with immediate, timed, or Ctrl+B detach support. */
export async function executeRootWaitWithBackground(params: {
	readonly pi: ExtensionAPI;
	readonly interactiveTui: boolean;
	readonly state: WaitUiDetachState;
	readonly coordinator: SubagentCoordinator;
	readonly owner: OwnerIdentity;
	readonly request: SubagentWaitRequest;
	readonly execution: {
		readonly toolCallId: string;
		readonly requestId: string;
	};
	readonly signal: AbortSignal | undefined;
}): Promise<DirectWaitToolResult | AgentOperationResponse> {
	const {
		pi,
		interactiveTui,
		state,
		coordinator,
		owner,
		request,
		execution,
		signal,
	} = params;
	if (signal?.aborted) {
		throw readCancellationError(signal);
	}
	if (
		!interactiveTui &&
		(request.background === true || request.wait_seconds !== undefined)
	) {
		throw new Error(
			"Background execution is not available for subagent_wait in non-interactive mode (background and wait_seconds are unsupported)",
		);
	}
	const bgCoordinator = getBackgroundTaskCoordinator(pi);
	const bgEnabled =
		interactiveTui &&
		allowsBackgroundTransition(
			execution.toolCallId,
			request.background,
			request.wait_seconds,
		) &&
		(bgCoordinator === undefined ||
			bgCoordinator.isEnabledForTool("subagent_wait"));
	const startedAt = performance.now();
	const pending = coordinator.wait(owner, request, execution);

	if (!bgEnabled) {
		const result = await raceWaitWithAbort({
			pending,
			coordinator,
			owner,
			execution,
			signal,
		});
		return toNormalWaitResult(coordinator, execution.toolCallId, result);
	}

	return await runDetachableRootWait({
		state,
		bgCoordinator,
		coordinator,
		owner,
		request,
		execution,
		signal,
		pending,
		startedAt,
	});
}

async function runDetachableRootWait(params: {
	readonly state: WaitUiDetachState;
	readonly bgCoordinator: BackgroundTaskCoordinator | undefined;
	readonly coordinator: SubagentCoordinator;
	readonly owner: OwnerIdentity;
	readonly request: SubagentWaitRequest;
	readonly execution: {
		readonly toolCallId: string;
		readonly requestId: string;
	};
	readonly signal: AbortSignal | undefined;
	readonly pending: Promise<SubagentNormalResult>;
	readonly startedAt: number;
}): Promise<DirectWaitToolResult | AgentOperationResponse> {
	const { state, bgCoordinator, coordinator, owner, request, execution } =
		params;
	const detachSentinel = new WaitBackgroundDetachError();
	const ctrl = createDetachControl({
		state,
		bgCoordinator,
		coordinator,
		owner,
		execution,
		detachSentinel,
		signal: params.signal,
	});
	const immediate = request.background === true || request.wait_seconds === 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	if (immediate) {
		ctrl.triggerDetach("explicit");
	} else {
		state.activeWaitDetachers.add(ctrl.manualDetacher);
		ctrl.attachForegroundHandle(
			bgCoordinator?.registerForegroundTask({
				toolCallId: execution.toolCallId,
				toolName: "subagent_wait",
				label: `subagent_wait (${request.sessionIds.join(",")})`,
				abortController: new AbortController(),
				onBackgroundRequested: ctrl.manualDetacher,
			}),
		);
		const timeoutMs = resolveWaitDetachTimeoutMs(
			request.wait_seconds,
			bgCoordinator,
		);
		if (timeoutMs !== undefined) {
			timer = setTimeout(() => {
				ctrl.triggerDetach("timeout");
			}, timeoutMs);
		}
	}

	try {
		const result = await raceWaitWithAbort({
			pending: params.pending,
			coordinator,
			owner,
			execution,
			signal: params.signal,
		});
		return toNormalWaitResult(coordinator, execution.toolCallId, result);
	} catch (error) {
		const detachReason = ctrl.getDetachReason();
		if (error === detachSentinel && detachReason !== undefined) {
			await ctrl.awaitDetachPromise();
			return buildDetachedWaitToolResult(
				request.sessionIds,
				detachReason,
				performance.now() - params.startedAt,
			);
		}
		throw error;
	} finally {
		ctrl.cleanup(timer);
	}
}

function createDetachControl(params: {
	readonly state: WaitUiDetachState;
	readonly bgCoordinator: BackgroundTaskCoordinator | undefined;
	readonly coordinator: SubagentCoordinator;
	readonly owner: OwnerIdentity;
	readonly execution: {
		readonly toolCallId: string;
		readonly requestId: string;
	};
	readonly detachSentinel: WaitBackgroundDetachError;
	readonly signal: AbortSignal | undefined;
}) {
	let detachReason: BackgroundTransitionReason | undefined;
	let settled = false;
	let detachPromise: Promise<boolean> | undefined;
	let fgHandle: ForegroundTaskHandle | undefined;
	let seenOtherForegroundIds = new Set<string>();
	let unsubscribeOtherTasks: () => void = () => undefined;

	const manualDetacher = (): void => {
		triggerDetach("manual");
	};
	const triggerDetach = (reason: BackgroundTransitionReason): void => {
		if (
			settled ||
			detachReason !== undefined ||
			params.signal?.aborted === true
		) {
			return;
		}
		detachReason = reason;
		params.state.activeWaitDetachers.delete(manualDetacher);
		if (reason === "manual") {
			updateManualCtrlBConsume({
				state: params.state,
				bgCoordinator: params.bgCoordinator,
				ownTaskId: fgHandle?.taskId,
				seenOtherForegroundIds,
			});
		}
		fgHandle?.completeForeground();
		detachPromise = params.coordinator.cancelWait(
			params.owner,
			params.execution,
			params.detachSentinel,
		);
	};
	return {
		triggerDetach,
		manualDetacher,
		attachForegroundHandle(handle: ForegroundTaskHandle | undefined): void {
			fgHandle = handle;
			const tracker = trackOtherForegroundTasks(
				params.bgCoordinator,
				handle?.taskId,
			);
			seenOtherForegroundIds = tracker.seenOtherForegroundIds;
			unsubscribeOtherTasks = tracker.unsubscribe;
		},
		getDetachReason: (): BackgroundTransitionReason | undefined => detachReason,
		awaitDetachPromise: async (): Promise<void> => {
			await detachPromise;
		},
		cleanup(timer: ReturnType<typeof setTimeout> | undefined): void {
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			params.state.activeWaitDetachers.delete(manualDetacher);
			unsubscribeOtherTasks();
			fgHandle?.completeForeground();
		},
	};
}

function trackOtherForegroundTasks(
	bgCoordinator: BackgroundTaskCoordinator | undefined,
	ownTaskId: string | undefined,
): {
	readonly seenOtherForegroundIds: Set<string>;
	readonly unsubscribe: () => void;
} {
	const seenOtherForegroundIds = new Set<string>();
	if (bgCoordinator === undefined || ownTaskId === undefined) {
		return { seenOtherForegroundIds, unsubscribe: () => undefined };
	}
	const recordForeground = (snapshot: BackgroundCoordinatorSnapshot): void => {
		for (const task of snapshot.tasks) {
			if (task.taskId !== ownTaskId && task.phase === "foreground") {
				seenOtherForegroundIds.add(task.taskId);
			}
		}
	};
	recordForeground(bgCoordinator.getSnapshot());
	const unsubscribe = bgCoordinator.subscribe(recordForeground);
	return { seenOtherForegroundIds, unsubscribe };
}

function hasOtherTaskMoving(
	bgCoordinator: BackgroundTaskCoordinator | undefined,
	ownTaskId: string | undefined,
	seenOtherForegroundIds: ReadonlySet<string>,
): boolean {
	if (bgCoordinator === undefined || ownTaskId === undefined) {
		return false;
	}
	for (const task of bgCoordinator.getSnapshot().tasks) {
		if (task.taskId === ownTaskId) {
			continue;
		}
		if (
			task.phase === "foreground" ||
			(seenOtherForegroundIds.has(task.taskId) &&
				task.phase === "background" &&
				task.transitionReason === "manual")
		) {
			return true;
		}
	}
	return false;
}

function updateManualCtrlBConsume(options: {
	readonly state: WaitUiDetachState;
	readonly bgCoordinator: BackgroundTaskCoordinator | undefined;
	readonly ownTaskId: string | undefined;
	readonly seenOtherForegroundIds: ReadonlySet<string>;
}): void {
	if (options.state.inManualShortcutDispatch) {
		return;
	}
	const willAnotherTaskMove = hasOtherTaskMoving(
		options.bgCoordinator,
		options.ownTaskId,
		options.seenOtherForegroundIds,
	);
	const shouldArmConsume = !willAnotherTaskMove;
	options.state.pendingCtrlBConsume = shouldArmConsume;
	if (shouldArmConsume) {
		queueMicrotask(() => {
			options.state.pendingCtrlBConsume = false;
		});
	}
}

function resolveWaitDetachTimeoutMs(
	waitSeconds: number | undefined,
	bgCoordinator: BackgroundTaskCoordinator | undefined,
): number | undefined {
	if (waitSeconds !== undefined && waitSeconds > 0) {
		const rawMs = Math.round(waitSeconds * MILLISECONDS_PER_SECOND);
		return Math.max(1, Math.min(rawMs, MAX_TIMER_MILLISECONDS));
	}
	if (bgCoordinator === undefined) {
		return undefined;
	}
	const tools = bgCoordinator.getConfig().tools;
	const toolConfig = Object.hasOwn(tools, "subagent_wait")
		? tools["subagent_wait"]
		: undefined;
	if (
		toolConfig?.waitTimeoutSeconds === undefined ||
		toolConfig.waitTimeoutSeconds <= 0
	) {
		return undefined;
	}
	const rawMs = Math.round(
		toolConfig.waitTimeoutSeconds * MILLISECONDS_PER_SECOND,
	);
	return Math.max(1, Math.min(rawMs, MAX_TIMER_MILLISECONDS));
}

async function raceWaitWithAbort(params: {
	readonly pending: Promise<SubagentNormalResult>;
	readonly coordinator: SubagentCoordinator;
	readonly owner: OwnerIdentity;
	readonly execution: {
		readonly toolCallId: string;
		readonly requestId: string;
	};
	readonly signal: AbortSignal | undefined;
}): Promise<SubagentNormalResult> {
	const { pending, coordinator, owner, execution, signal } = params;
	if (signal === undefined) {
		return await pending;
	}
	let cancel = (): void => undefined;
	const cancellation = new Promise<SubagentNormalResult>((resolve, reject) => {
		cancel = () => {
			coordinator
				.cancelWait(owner, execution, readCancellationError(signal))
				.then(() => pending)
				.then(resolve, reject);
		};
		signal.addEventListener("abort", cancel, { once: true });
	});
	try {
		return await Promise.race([pending, cancellation]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

function toNormalWaitResult(
	coordinator: SubagentCoordinator,
	toolCallId: string,
	result: SubagentNormalResult,
): AgentOperationResponse {
	const evidence = coordinator.takeWaitEvidence(toolCallId);
	return evidence === undefined
		? { kind: "ok", result }
		: { kind: "ok", result, evidence };
}

function buildDetachedWaitToolResult(
	sessionIds: readonly number[],
	reason: BackgroundTransitionReason,
	elapsedMs: number,
): DirectWaitToolResult {
	return {
		kind: "direct",
		toolResult: {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						outcome: "backgrounded",
						reason,
						sessionIds,
						message: WAIT_DETACH_MESSAGE,
					}),
				},
			],
			details: {
				outcome: "backgrounded",
				reason,
				sessionIds,
				elapsedMs,
			},
		},
	};
}
