import type {
	AgentEndEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isAbortedAgentRun } from "../agent-end-state.ts";
import { isCompactionInterruptionActive } from "../compaction-trigger-protocol.ts";
import {
	beginAsyncCallbackBuffering,
	deliverAsyncCallback,
	discardBufferedAsyncCallbacks,
	finishAsyncCallbackBuffering,
	getAsyncCallbackEpoch,
	hasContextPendingMessages,
	hasPendingCallbackTurn,
	isRunCancellationActive,
	recordAgentEndState,
	recordAgentSettled,
	recordAgentStart,
	registerAsyncCompletionTracker,
	resetAsyncCompletionTracker,
} from "./completion-gate.ts";

export {
	recordAgentEndState,
	recordAgentSettled,
	recordAgentStart,
	registerAsyncCompletionTracker,
	resetAsyncCompletionTracker,
};

import {
	DEFAULT_BACKGROUND_TASKS_CONFIG,
	MAX_TIMER_MILLISECONDS,
	MILLISECONDS_PER_SECOND,
	resolveToolBackgroundConfig,
} from "./config.ts";
import {
	type ActiveSubagentSummary,
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	BACKGROUND_TASKS_ACTIVE_COUNT_CHANNEL,
	BACKGROUND_TASKS_COORDINATOR_CHANNEL,
	type BackgroundCallbackMessageContent,
	type BackgroundCoordinatorSnapshot,
	type BackgroundSnapshotListener,
	type BackgroundTaskCoordinator,
	type BackgroundTaskCoordinatorOptions,
	type BackgroundTaskHandle,
	type BackgroundTaskPhase,
	type BackgroundTaskResultDetails,
	type BackgroundTaskSettlement,
	type BackgroundTaskSnapshot,
	type BackgroundTasksConfig,
	type BackgroundTransitionReason,
	type ForegroundTaskHandle,
	type ForegroundTaskRegistration,
	type ImmediateBackgroundTaskRegistration,
	RUN_SUBAGENT_ABORT_CHANNEL,
	RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL,
	RUN_SUBAGENT_LIST_CHANNEL,
	SESSION_SHUTDOWN_CHANNEL,
	type SubagentAbortRequest,
	type SubagentAbortResult,
} from "./contracts.ts";

interface CoordinatorHolder {
	readonly coordinator: BackgroundTaskCoordinatorImpl;
	stale: boolean;
}

interface CoordinatorSlot {
	holder: CoordinatorHolder | undefined;
}

interface ActiveCountSlot {
	count: number;
}

interface CustomMessagePayload {
	readonly customType: typeof BACKGROUND_TASK_RESULT_CUSTOM_TYPE;
	readonly content: BackgroundCallbackMessageContent;
	readonly display: true;
	readonly details: BackgroundTaskResultDetails;
}

interface TrackedTask {
	readonly originEntryId: string | undefined;
	readonly taskId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly label: string;
	phase: BackgroundTaskPhase;
	readonly startedAt: number;
	backgroundedAt: number | undefined;
	transitionReason: BackgroundTransitionReason | undefined;
	readonly abortController: AbortController;
	onBackgroundRequested: (() => void) | undefined;
	suppressCallback: boolean;
	settled: boolean;
}

const holderByPi = new WeakMap<ExtensionAPI, CoordinatorHolder>();

/** Looks up the active coordinator for this Pi session without creating one. */
export function getBackgroundTaskCoordinator(
	pi: ExtensionAPI,
): BackgroundTaskCoordinator | undefined {
	const cached = holderByPi.get(pi);
	if (cached !== undefined && !cached.stale) {
		return cached.coordinator;
	}

	const slot: CoordinatorSlot = { holder: undefined };
	if (hasEventEmitter(pi)) {
		pi.events.emit(BACKGROUND_TASKS_COORDINATOR_CHANNEL, slot);
	}
	if (slot.holder !== undefined && !slot.holder.stale) {
		holderByPi.set(pi, slot.holder);
		return slot.holder.coordinator;
	}
	return undefined;
}

/** Returns the existing active coordinator or creates and shares a new one on pi.events. */
export function getOrCreateBackgroundTaskCoordinator(
	pi: ExtensionAPI,
	options?: BackgroundTaskCoordinatorOptions,
): BackgroundTaskCoordinator {
	const existing = getBackgroundTaskCoordinator(pi);
	if (existing !== undefined) {
		if (options?.config !== undefined) {
			existing.setConfig(options.config);
		}
		return existing;
	}

	const holder: CoordinatorHolder = {
		coordinator: new BackgroundTaskCoordinatorImpl(pi, options, () => {
			holder.stale = true;
		}),
		stale: false,
	};
	holderByPi.set(pi, holder);

	if (hasEventSubscriber(pi)) {
		const unsubCoordinator = pi.events.on(
			BACKGROUND_TASKS_COORDINATOR_CHANNEL,
			(data: unknown) => {
				if (!holder.stale && isCoordinatorSlot(data)) {
					data.holder = holder;
				}
			},
		);
		const unsubActiveCount = pi.events.on(
			BACKGROUND_TASKS_ACTIVE_COUNT_CHANNEL,
			(data: unknown) => {
				if (!holder.stale && isActiveCountSlot(data)) {
					data.count = holder.coordinator.getActiveBackgroundCount();
				}
			},
		);
		holder.coordinator.attachUnsubscribers([
			unsubCoordinator,
			unsubActiveCount,
		]);
	}

	return holder.coordinator;
}

/** Marks the cached coordinator holder stale so the next session creates a new one. */
export function markBackgroundTaskCoordinatorStale(pi: ExtensionAPI): void {
	const holder = holderByPi.get(pi);
	if (holder !== undefined) {
		holder.stale = true;
	}
}

/** Queries active background tasks registered in the coordinator for this session. */
export function getActiveBackgroundTaskCount(pi: ExtensionAPI): number {
	return queryEventBusCount(pi, BACKGROUND_TASKS_ACTIVE_COUNT_CHANNEL);
}

/** Notifies cross-extension listeners that session shutdown is starting before async teardown runs. */
export function notifySessionShutdown(pi: ExtensionAPI): void {
	if (hasEventEmitter(pi)) {
		pi.events.emit(SESSION_SHUTDOWN_CHANNEL, {});
	}
}

/** Queries active root subagent sessions/waits via run-subagent's event channel. */
export function getActiveSubagentCount(pi: ExtensionAPI): number {
	return queryEventBusCount(pi, RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL);
}

/** Returns total active asynchronous work (background tasks + active subagents). */
export function getActiveAsyncWorkCount(pi: ExtensionAPI): number {
	return getActiveBackgroundTaskCount(pi) + getActiveSubagentCount(pi);
}

/**
 * Defers successful RPC completions to settlement and guards other completions
 * against asynchronous work that is active, queued, or changes during a config read.
 */
export async function runCompletionNotificationGate<T>(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: unknown;
	readonly event?: unknown;
	readonly isCompletedRun: boolean;
	readonly readConfig: () => Promise<T>;
	readonly onPendingCallbackDefer?: () => void;
}): Promise<T | undefined> {
	if (isCompactionInterruptionActive(options.pi)) {
		return undefined;
	}
	if (!options.isCompletedRun) {
		recordAgentEndState(options.pi, options.event, options.ctx);
		return undefined;
	}
	const { ctx } = options;
	// Pi may continue RPC after agent_end without a task or callback in the interactive queue.
	if (
		typeof ctx === "object" &&
		ctx !== null &&
		"mode" in ctx &&
		ctx.mode === "rpc"
	) {
		options.onPendingCallbackDefer?.();
		return undefined;
	}
	const outcome = await evaluateCompletionGate(
		options.pi,
		ctx,
		options.readConfig,
	);
	if (outcome.pendingCallbackOnly) {
		options.onPendingCallbackDefer?.();
	}
	return outcome.config;
}

/**
 * Checks deferred notifications at agent_settled, when Pi will not continue the
 * run and queued follow-ups have been delivered or cleared.
 */
export async function runSettledCompletionNotificationGate<T>(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: unknown;
	readonly event?: unknown;
	readonly isAllowedProcess: boolean;
	readonly hasDeferredNotification: boolean;
	readonly readConfig: () => Promise<T>;
}): Promise<T | undefined> {
	recordAgentSettled(options.pi);
	if (
		!options.isAllowedProcess ||
		!options.hasDeferredNotification ||
		isCompactionInterruptionActive(options.pi) ||
		isAbortedSettledEvent(options.event)
	) {
		return undefined;
	}
	const outcome = await evaluateCompletionGate(
		options.pi,
		options.ctx,
		options.readConfig,
	);
	return outcome.config;
}

async function evaluateCompletionGate<T>(
	pi: ExtensionAPI,
	ctx: unknown,
	readConfig: () => Promise<T>,
): Promise<{
	readonly config: T | undefined;
	readonly pendingCallbackOnly: boolean;
}> {
	const epochBefore = getAsyncCallbackEpoch(pi);
	if (isCompletionNotificationSuppressed(pi, ctx)) {
		return {
			config: undefined,
			pendingCallbackOnly: shouldDeferPendingCallback(pi, ctx),
		};
	}
	const config = await readConfig();
	if (
		getAsyncCallbackEpoch(pi) !== epochBefore ||
		isCompletionNotificationSuppressed(pi, ctx)
	) {
		return {
			config: undefined,
			pendingCallbackOnly: shouldDeferPendingCallback(pi, ctx),
		};
	}
	return { config, pendingCallbackOnly: false };
}

function shouldDeferPendingCallback(pi: ExtensionAPI, ctx: unknown): boolean {
	return (
		getActiveAsyncWorkCount(pi) === 0 &&
		!hasContextPendingMessages(ctx) &&
		hasPendingCallbackTurn(pi)
	);
}

function isAbortedSettledEvent(event: unknown): boolean {
	return (
		typeof event === "object" &&
		event !== null &&
		(event as { readonly aborted?: unknown }).aborted === true
	);
}

function isCompletionNotificationSuppressed(
	pi: ExtensionAPI,
	ctx: unknown,
): boolean {
	return (
		getActiveAsyncWorkCount(pi) > 0 ||
		hasPendingCallbackTurn(pi) ||
		hasContextPendingMessages(ctx)
	);
}

/** Lists active direct root subagents via run-subagent's event channel. */
export function listActiveSubagents(
	pi: ExtensionAPI,
): readonly ActiveSubagentSummary[] {
	if (!hasEventEmitter(pi)) {
		return [];
	}
	const slot: { readonly sessions: unknown[] } = { sessions: [] };
	pi.events.emit(RUN_SUBAGENT_LIST_CHANNEL, slot);
	return slot.sessions.filter(isActiveSubagentSummary);
}

/** Stops one or all active direct root subagents via run-subagent's event channel. */
export async function abortActiveSubagents(
	pi: ExtensionAPI,
	request: SubagentAbortRequest,
): Promise<SubagentAbortResult> {
	if (!hasEventEmitter(pi)) {
		return { kind: "not_found", stoppedSessionIds: [] };
	}
	const slot: {
		readonly sessionId?: number | undefined;
		readonly invocationId?: string | undefined;
		readonly all?: boolean | undefined;
		promise: Promise<unknown> | undefined;
	} = {
		...(request.sessionId === undefined
			? {}
			: { sessionId: request.sessionId }),
		...(request.invocationId === undefined
			? {}
			: { invocationId: request.invocationId }),
		...(request.all === undefined ? {} : { all: request.all }),
		promise: undefined,
	};
	pi.events.emit(RUN_SUBAGENT_ABORT_CHANNEL, slot);
	if (slot.promise === undefined) {
		return { kind: "not_found", stoppedSessionIds: [] };
	}
	const raw = await slot.promise;
	return parseSubagentAbortResult(raw);
}

function queryEventBusCount(pi: ExtensionAPI, channel: string): number {
	if (!hasEventEmitter(pi)) {
		return 0;
	}
	const slot: ActiveCountSlot = { count: 0 };
	pi.events.emit(channel, slot);
	if (
		typeof slot.count === "number" &&
		Number.isFinite(slot.count) &&
		slot.count > 0
	) {
		return Math.floor(slot.count);
	}
	return 0;
}

class BackgroundTaskCoordinatorImpl implements BackgroundTaskCoordinator {
	private readonly tasks = new Map<string, TrackedTask>();
	private readonly listeners = new Set<BackgroundSnapshotListener>();
	private readonly unsubscribers: Array<() => void> = [];
	private config: BackgroundTasksConfig;
	private sessionManager: ExtensionContext["sessionManager"] | undefined;
	private readonly now: () => number;
	private readonly createTaskIdFn: (() => string) | undefined;
	private shutDown = false;
	private nextTaskNumber = 0;

	public constructor(
		private readonly pi: ExtensionAPI,
		options: BackgroundTaskCoordinatorOptions | undefined,
		private readonly onShutdownStale: () => void,
	) {
		this.config = options?.config ?? DEFAULT_BACKGROUND_TASKS_CONFIG;
		this.now = options?.now ?? (() => Date.now());
		this.createTaskIdFn = options?.createTaskId;
		registerAsyncCompletionTracker(pi);
	}

	public attachUnsubscribers(callbacks: readonly (() => void)[]): void {
		for (const callback of callbacks) {
			this.unsubscribers.push(callback);
		}
	}

	public getConfig(): BackgroundTasksConfig {
		return this.config;
	}

	public setConfig(config: BackgroundTasksConfig): void {
		this.config = config;
		this.notifySubscribers();
	}

	public isEnabledForTool(toolName: string): boolean {
		return resolveToolBackgroundConfig(this.config, toolName).enabled;
	}

	public getWaitTimeoutMsForTool(toolName: string): number {
		const resolved = resolveToolBackgroundConfig(this.config, toolName);
		if (!resolved.enabled || resolved.waitTimeoutSeconds <= 0) {
			return 0;
		}
		return Math.min(
			Math.round(resolved.waitTimeoutSeconds * MILLISECONDS_PER_SECOND),
			MAX_TIMER_MILLISECONDS,
		);
	}

	public hasForegroundBackgroundableTasks(): boolean {
		for (const task of this.tasks.values()) {
			if (task.phase === "foreground" && !task.settled) {
				return true;
			}
		}
		return false;
	}

	public backgroundActiveForegroundTasks(): number {
		if (this.shutDown) {
			return 0;
		}
		const foregroundTasks = [...this.tasks.values()].filter(
			(task) => task.phase === "foreground" && !task.settled,
		);
		let moved = 0;
		for (const task of foregroundTasks) {
			const request = task.onBackgroundRequested;
			if (request !== undefined) {
				request();
				if (task.phase === "background") {
					moved += 1;
				}
			}
		}
		return moved;
	}

	public getActiveForegroundCount(): number {
		let count = 0;
		for (const task of this.tasks.values()) {
			if (task.phase === "foreground" && !task.settled) {
				count += 1;
			}
		}
		return count;
	}

	public getActiveBackgroundCount(): number {
		let count = 0;
		for (const task of this.tasks.values()) {
			if (task.phase === "background" && !task.settled) {
				count += 1;
			}
		}
		return count;
	}

	public getSnapshot(): BackgroundCoordinatorSnapshot {
		const snapshots: BackgroundTaskSnapshot[] = [];
		let foregroundCount = 0;
		let backgroundCount = 0;
		for (const task of this.tasks.values()) {
			if (task.settled) {
				continue;
			}
			if (task.phase === "foreground") {
				foregroundCount += 1;
			} else {
				backgroundCount += 1;
			}
			snapshots.push(toTaskSnapshot(task));
		}
		return { foregroundCount, backgroundCount, tasks: snapshots };
	}

	public subscribe(listener: BackgroundSnapshotListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	public registerForegroundTask(
		registration: ForegroundTaskRegistration,
	): ForegroundTaskHandle {
		const taskId = this.allocateTaskId();
		const startedAt = this.now();
		const task: TrackedTask = {
			taskId,
			toolCallId: registration.toolCallId,
			toolName: registration.toolName,
			label: registration.label,
			phase: "foreground",
			originEntryId: this.getCallingAssistantEntryId(),
			startedAt,
			backgroundedAt: undefined,
			transitionReason: undefined,
			abortController: registration.abortController,
			onBackgroundRequested: registration.onBackgroundRequested,
			suppressCallback: this.shutDown,
			settled: this.shutDown,
		};
		if (!this.shutDown) {
			this.tasks.set(taskId, task);
			this.notifySubscribers();
		} else {
			task.abortController.abort();
		}
		return {
			taskId,
			startedAt,
			moveToBackground: (reason) => this.moveTaskToBackground(task, reason),
			completeForeground: () => this.completeForegroundTask(task),
			settleBackground: (settlement) =>
				this.settleBackgroundTask(task, settlement),
		};
	}

	public registerImmediateBackgroundTask(
		registration: ImmediateBackgroundTaskRegistration,
	): BackgroundTaskHandle {
		const taskId = this.allocateTaskId();
		const startedAt = this.now();
		const task: TrackedTask = {
			taskId,
			toolCallId: registration.toolCallId,
			toolName: registration.toolName,
			label: registration.label,
			phase: "background",
			originEntryId: this.getCallingAssistantEntryId(),
			startedAt,
			backgroundedAt: startedAt,
			transitionReason: "explicit",
			abortController: registration.abortController,
			onBackgroundRequested: undefined,
			suppressCallback: this.shutDown,
			settled: this.shutDown,
		};
		if (this.shutDown) {
			task.abortController.abort();
		} else {
			this.tasks.set(taskId, task);
			this.notifySubscribers();
		}
		return {
			taskId,
			startedAt,
			settleBackground: (settlement) =>
				this.settleBackgroundTask(task, settlement),
		};
	}

	public abortTask(taskId: string): boolean {
		const task = this.tasks.get(taskId);
		if (task === undefined || task.settled || task.phase !== "background") {
			return false;
		}
		task.suppressCallback = true;
		task.settled = true;
		task.onBackgroundRequested = undefined;
		this.tasks.delete(taskId);
		this.notifySubscribers();
		task.abortController.abort();
		return true;
	}

	public abortAll(): number {
		return this.abortAllTasks("background");
	}

	public handleSessionStart(
		sessionManager?: ExtensionContext["sessionManager"],
	): void {
		this.sessionManager = sessionManager ?? this.sessionManager;
		discardBufferedAsyncCallbacks(this.pi);
		this.abortAllTasks();
	}

	public handleAgentEnd(
		event: AgentEndEvent,
		ctx: Pick<ExtensionContext, "signal">,
	): void {
		if (isCompactionInterruptionActive(this.pi)) {
			return;
		}
		recordAgentEndState(this.pi, event, ctx);
		if (!this.config.abortOnEscape) {
			return;
		}
		if (isAbortedAgentRun(event) || ctx.signal?.aborted === true) {
			this.abortAllTasks();
		}
	}

	public handleSessionBeforeCompact(signal?: AbortSignal): void {
		if (!this.shutDown) {
			beginAsyncCallbackBuffering(this.pi, signal);
		}
	}

	public handleSessionCompactEnd(aborted = false): void {
		if (!this.shutDown) {
			finishAsyncCallbackBuffering(this.pi, aborted);
		}
	}

	public handleSessionShutdown(): void {
		this.shutDown = true;
		discardBufferedAsyncCallbacks(this.pi);
		notifySessionShutdown(this.pi);
		this.abortAllTasks();
		for (const unsubscribe of this.unsubscribers.splice(0)) {
			unsubscribe();
		}
		this.onShutdownStale();
	}

	private moveTaskToBackground(
		task: TrackedTask,
		reason: BackgroundTransitionReason,
	): boolean {
		if (
			this.shutDown ||
			task.settled ||
			task.phase !== "foreground" ||
			!this.tasks.has(task.taskId)
		) {
			return false;
		}
		task.phase = "background";
		task.backgroundedAt = this.now();
		task.transitionReason = reason;
		task.onBackgroundRequested = undefined;
		this.notifySubscribers();
		return true;
	}

	private completeForegroundTask(task: TrackedTask): void {
		if (task.settled || task.phase !== "foreground") {
			return;
		}
		task.settled = true;
		task.onBackgroundRequested = undefined;
		this.tasks.delete(task.taskId);
		this.notifySubscribers();
	}

	/** Anchors direct and nested tool calls to the assistant message that started execution. */
	private getCallingAssistantEntryId(): string | undefined {
		return this.sessionManager
			?.getBranch()
			.slice()
			.reverse()
			.find(
				(entry) =>
					entry.type === "message" && entry.message.role === "assistant",
			)?.id;
	}

	private settleBackgroundTask(
		task: TrackedTask,
		settlement: BackgroundTaskSettlement,
	): void {
		if (task.settled) {
			return;
		}
		task.settled = true;
		task.onBackgroundRequested = undefined;
		const message =
			this.shutDown ||
			task.suppressCallback ||
			(this.config.abortOnEscape && isRunCancellationActive(this.pi))
				? undefined
				: buildCallbackPayload(task, settlement);
		if (this.tasks.delete(task.taskId)) {
			this.notifySubscribers();
		}
		if (message !== undefined) {
			deliverAsyncCallback(this.pi, message, this.config.deliverAs, {
				canDeliver: () =>
					!this.shutDown &&
					(this.sessionManager === undefined ||
						this.sessionManager
							.getBranch()
							.some((entry) => entry.id === task.originEntryId)),
				preserveOnAbort: !this.config.abortOnEscape,
			});
		}
	}

	private abortAllTasks(targetPhase?: BackgroundTaskPhase): number {
		const activeTasks = [...this.tasks.values()].filter(
			(task) => targetPhase === undefined || task.phase === targetPhase,
		);
		if (activeTasks.length === 0) {
			return 0;
		}
		for (const task of activeTasks) {
			task.suppressCallback = true;
			task.settled = true;
			task.onBackgroundRequested = undefined;
			this.tasks.delete(task.taskId);
		}
		this.notifySubscribers();
		for (const task of activeTasks) {
			task.abortController.abort();
		}
		return activeTasks.length;
	}

	private allocateTaskId(): string {
		if (this.createTaskIdFn !== undefined) {
			return this.createTaskIdFn();
		}
		this.nextTaskNumber += 1;
		return `bg-${this.nextTaskNumber}`;
	}

	private notifySubscribers(): void {
		if (this.listeners.size === 0) {
			return;
		}
		const snapshot = this.getSnapshot();
		for (const listener of [...this.listeners]) {
			listener(snapshot);
		}
	}
}

function buildCallbackPayload(
	task: TrackedTask,
	settlement: BackgroundTaskSettlement,
): CustomMessagePayload {
	const details: BackgroundTaskResultDetails = {
		taskId: task.taskId,
		toolName: task.toolName,
		label: task.label,
		status: settlement.status,
		durationMs: Math.max(0, settlement.durationMs),
		...(settlement.summary === undefined
			? {}
			: { summary: settlement.summary }),
		...(settlement.error === undefined ? {} : { error: settlement.error }),
	};
	return {
		customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
		content: settlement.content,
		display: true,
		details,
	};
}

function toTaskSnapshot(task: TrackedTask): BackgroundTaskSnapshot {
	return {
		taskId: task.taskId,
		toolCallId: task.toolCallId,
		toolName: task.toolName,
		label: task.label,
		phase: task.phase,
		startedAt: task.startedAt,
		...(task.backgroundedAt === undefined
			? {}
			: { backgroundedAt: task.backgroundedAt }),
		...(task.transitionReason === undefined
			? {}
			: { transitionReason: task.transitionReason }),
	};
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

function isCoordinatorSlot(data: unknown): data is CoordinatorSlot {
	return typeof data === "object" && data !== null && "holder" in data;
}

function isActiveCountSlot(data: unknown): data is ActiveCountSlot {
	return (
		typeof data === "object" &&
		data !== null &&
		"count" in data &&
		typeof (data as { readonly count?: unknown }).count === "number"
	);
}

function isActiveSubagentSummary(data: unknown): data is ActiveSubagentSummary {
	if (typeof data !== "object" || data === null) {
		return false;
	}
	const record = data as Record<string, unknown>;
	return (
		typeof record["sessionId"] === "number" &&
		Number.isInteger(record["sessionId"]) &&
		record["sessionId"] > 0 &&
		(record["invocationId"] === undefined ||
			(typeof record["invocationId"] === "string" &&
				record["invocationId"].length > 0)) &&
		typeof record["agentId"] === "string" &&
		typeof record["taskName"] === "string" &&
		typeof record["startedAtMs"] === "number" &&
		Number.isFinite(record["startedAtMs"])
	);
}

function parseSubagentAbortResult(raw: unknown): SubagentAbortResult {
	if (typeof raw !== "object" || raw === null) {
		return { kind: "not_found", stoppedSessionIds: [] };
	}
	const record = raw as Record<string, unknown>;
	const kind = record["kind"];
	const validKind =
		kind === "stopped" || kind === "already_terminal" || kind === "not_found"
			? kind
			: "not_found";
	const stoppedSessionIds = Array.isArray(record["stoppedSessionIds"])
		? record["stoppedSessionIds"].filter(
				(id): id is number =>
					typeof id === "number" && Number.isInteger(id) && id > 0,
			)
		: [];
	const message =
		typeof record["message"] === "string" ? record["message"] : undefined;
	return {
		kind: validKind,
		stoppedSessionIds,
		...(message === undefined ? {} : { message }),
	};
}
