import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import type {
	AgentEndEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";

/** Event bus channel for synchronous cross-extension coordinator lookup. */
export const BACKGROUND_TASKS_COORDINATOR_CHANNEL =
	"pi-agent-suite:background-tasks:request";

/** Event bus channel for querying active background task count. */
export const BACKGROUND_TASKS_ACTIVE_COUNT_CHANNEL =
	"pi-agent-suite:background-tasks:active-count";

/** Event bus channel for querying active root subagent count (answered by run-subagent). */
export const RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL =
	"pi-agent-suite:run-subagent:active-count";

/** Event bus channel for listing active root subagents (answered by run-subagent). */
export const RUN_SUBAGENT_LIST_CHANNEL = "pi-agent-suite:run-subagent:list";

/** Event bus channel for stopping active root subagents (handled by run-subagent). */
export const RUN_SUBAGENT_ABORT_CHANNEL = "pi-agent-suite:run-subagent:abort";

/** Event bus channel broadcast when any extension starts session shutdown. */
export const SESSION_SHUTDOWN_CHANNEL = "pi-agent-suite:session-shutdown";

/** Summary of an active direct subagent returned across extensions. */
export interface ActiveSubagentSummary {
	readonly sessionId: number;
	readonly invocationId?: string | undefined;
	readonly agentId: string;
	readonly taskName: string;
	readonly startedAtMs: number;
}

/** Request payload for stopping one or all active root subagents. */
export interface SubagentAbortRequest {
	readonly sessionId?: number | undefined;
	readonly invocationId?: string | undefined;
	readonly all?: boolean | undefined;
}

/** Result returned by run-subagent when stopping active subagents. */
export interface SubagentAbortResult {
	readonly kind: "stopped" | "already_terminal" | "not_found";
	readonly stoppedSessionIds: readonly number[];
	readonly message?: string | undefined;
}

/** Custom message type emitted when a backgrounded tool finishes. */
export const BACKGROUND_TASK_RESULT_CUSTOM_TYPE = "background-task-result";

/** Supported message delivery modes when waking the parent session. */
export type BackgroundDeliverAs = "followUp" | "steer" | "nextTurn";

/** Per-tool override settings inside background-tools config.json. */
export interface BackgroundToolConfig {
	readonly enabled?: boolean;
	readonly waitTimeoutSeconds?: number;
}

/** Validated configuration for background-tools and shared background runner. */
export interface BackgroundTasksConfig {
	readonly enabled: boolean;
	readonly waitTimeoutSeconds: number;
	readonly deliverAs: BackgroundDeliverAs;
	readonly shortcut: KeyId;
	readonly shortcutHintDelaySeconds: number;
	readonly abortOnEscape: boolean;
	readonly tools: Readonly<Record<string, BackgroundToolConfig>>;
}

/** Effective background settings resolved for a single tool name. */
export interface ResolvedToolBackgroundConfig {
	readonly enabled: boolean;
	readonly waitTimeoutSeconds: number;
}

/** Result of reading and validating background-tools config.json. */
export type BackgroundTasksConfigResult =
	| { readonly kind: "valid"; readonly config: BackgroundTasksConfig }
	| { readonly kind: "invalid"; readonly issue: string };

/** Lifecycle phase of a tracked tool execution. */
export type BackgroundTaskPhase = "foreground" | "background";

/** Reason a tool transitioned from foreground to background. */
export type BackgroundTransitionReason = "explicit" | "timeout" | "manual";

/** Terminal status recorded in background-task-result message details. */
export type BackgroundTaskTerminalStatus = "completed" | "failed" | "aborted";

/** Structured details attached to each background-task-result custom message. */
export interface BackgroundTaskResultDetails {
	readonly taskId: string;
	readonly toolName: string;
	readonly label: string;
	readonly status: BackgroundTaskTerminalStatus;
	readonly durationMs: number;
	readonly summary?: string;
	readonly error?: string;
}

/** Builds the shared result message without deciding when or how to deliver it. */
export function buildCallbackPayload(
	task: Pick<BackgroundTaskResultDetails, "taskId" | "toolName" | "label">,
	settlement: BackgroundTaskSettlement,
) {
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
	} as const;
}

/** Immutable snapshot of a single tracked task. */
export interface BackgroundTaskSnapshot {
	readonly taskId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly label: string;
	readonly phase: BackgroundTaskPhase;
	readonly startedAt: number;
	readonly backgroundedAt?: number;
	readonly transitionReason?: BackgroundTransitionReason;
}

/** Immutable coordinator state snapshot delivered to UI subscribers. */
export interface BackgroundCoordinatorSnapshot {
	readonly foregroundCount: number;
	readonly backgroundCount: number;
	readonly tasks: readonly BackgroundTaskSnapshot[];
}

/** Context supplied when formatting the immediate foreground return value. */
export interface BackgroundStartInfo<T = unknown> {
	readonly taskId: string;
	readonly toolName: string;
	readonly label: string;
	readonly reason: BackgroundTransitionReason;
	readonly elapsedMs: number;
	readonly lastPartialResult: AgentToolResult<T> | undefined;
}

/** Outcome supplied when formatting the deferred callback message. */
export interface BackgroundTaskOutcome<T = unknown> {
	readonly taskId: string;
	readonly toolName: string;
	readonly label: string;
	readonly status: BackgroundTaskTerminalStatus;
	readonly durationMs: number;
	readonly result: AgentToolResult<T> | undefined;
	readonly error: string | undefined;
}

/** Content accepted by pi.sendMessage for background completion callbacks. */
export type BackgroundCallbackMessageContent =
	| string
	| AgentToolResult<unknown>["content"];

/** Formatted callback content and optional short summary for rendering. */
export interface BackgroundCallbackMessagePayload {
	readonly content: BackgroundCallbackMessageContent;
	readonly summary?: string | undefined;
}

/** Injectable clock and timer functions for deterministic testing. */
export interface BackgroundTimerDependencies {
	readonly now?: (() => number) | undefined;
	readonly setTimer?:
		| ((handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>)
		| undefined;
	readonly clearTimer?:
		| ((timer: ReturnType<typeof setTimeout>) => void)
		| undefined;
}

/** Optional configuration and clock overrides for creating a coordinator. */
export interface BackgroundTaskCoordinatorOptions
	extends BackgroundTimerDependencies {
	readonly config?: BackgroundTasksConfig | undefined;
	readonly createTaskId?: (() => string) | undefined;
}

/** Registration input for a task that starts in the foreground with background fallback. */
export interface ForegroundTaskRegistration {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly label: string;
	readonly abortController: AbortController;
	readonly onBackgroundRequested: () => void;
}

/** Registration input for a task launched directly in the background. */
export interface ImmediateBackgroundTaskRegistration {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly label: string;
	readonly abortController: AbortController;
}

/** Terminal payload delivered to the coordinator once a background task finishes. */
export interface BackgroundTaskSettlement {
	readonly status: BackgroundTaskTerminalStatus;
	readonly durationMs: number;
	readonly content: BackgroundCallbackMessageContent;
	readonly summary?: string | undefined;
	readonly error?: string | undefined;
}

/** Coordinator handle for a task registered initially in the foreground. */
export interface ForegroundTaskHandle {
	readonly taskId: string;
	readonly startedAt: number;
	moveToBackground(reason: BackgroundTransitionReason): boolean;
	completeForeground(): void;
	settleBackground(settlement: BackgroundTaskSettlement): void;
}

/** Coordinator handle for a task registered directly in the background. */
export interface BackgroundTaskHandle {
	readonly taskId: string;
	readonly startedAt: number;
	settleBackground(settlement: BackgroundTaskSettlement): void;
}

/** Observes changes to the active task snapshot. */
export type BackgroundSnapshotListener = (
	snapshot: BackgroundCoordinatorSnapshot,
) => void;

/** Per-session coordinator shared across extensions via pi.events. */
export interface BackgroundTaskCoordinator {
	getConfig(): BackgroundTasksConfig;
	setConfig(config: BackgroundTasksConfig): void;
	isEnabledForTool(toolName: string): boolean;
	getWaitTimeoutMsForTool(toolName: string): number;
	hasForegroundBackgroundableTasks(): boolean;
	backgroundActiveForegroundTasks(): number;
	getActiveForegroundCount(): number;
	getActiveBackgroundCount(): number;
	getSnapshot(): BackgroundCoordinatorSnapshot;
	subscribe(listener: BackgroundSnapshotListener): () => void;
	registerForegroundTask(
		registration: ForegroundTaskRegistration,
	): ForegroundTaskHandle;
	registerImmediateBackgroundTask(
		registration: ImmediateBackgroundTaskRegistration,
	): BackgroundTaskHandle;
	abortTask(taskId: string): boolean;
	abortAll(): number;
	handleSessionStart(sessionManager?: ExtensionContext["sessionManager"]): void;
	handleAgentEnd(
		event: AgentEndEvent,
		ctx: Pick<ExtensionContext, "signal">,
	): void;
	handleSessionBeforeCompact(signal?: AbortSignal): void;
	handleSessionCompactEnd(aborted?: boolean): void;
	handleSessionShutdown(): void;
}

/** Options passed to runWithBackgroundSupport to wrap any tool execution. */
export interface RunWithBackgroundSupportOptions<T = unknown>
	extends BackgroundTimerDependencies {
	readonly pi: ExtensionAPI;
	readonly ctx: Pick<ExtensionContext, "hasUI" | "mode" | "signal">;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly label: string;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<T> | undefined;
	readonly background?: boolean | undefined;
	readonly waitSeconds?: number | undefined;
	readonly env?: NodeJS.ProcessEnv | undefined;
	readonly executeTask: (
		taskSignal: AbortSignal,
		update: AgentToolUpdateCallback<T>,
	) => Promise<AgentToolResult<T>>;
	readonly formatBackgroundResult?:
		| ((info: BackgroundStartInfo<T>) => AgentToolResult<T>)
		| undefined;
	readonly formatCallbackMessage?:
		| ((outcome: BackgroundTaskOutcome<T>) => BackgroundCallbackMessagePayload)
		| undefined;
}
