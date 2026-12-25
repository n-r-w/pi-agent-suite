import { env as processEnv } from "node:process";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { isChildAgentProcess } from "../child-agent-environment.ts";
import { truncateTextByCodeUnits } from "../display-width.ts";
import { MAX_TIMER_MILLISECONDS, MILLISECONDS_PER_SECOND } from "./config.ts";
import type {
	BackgroundCallbackMessagePayload,
	BackgroundStartInfo,
	BackgroundTaskCoordinator,
	BackgroundTaskHandle,
	BackgroundTaskOutcome,
	BackgroundTaskSettlement,
	BackgroundTaskTerminalStatus,
	ForegroundTaskHandle,
	RunWithBackgroundSupportOptions,
} from "./contracts.ts";
import { getBackgroundTaskCoordinator } from "./coordinator.ts";
import { isInteractiveTuiSession } from "./session-mode.ts";

/** Bounds repeated arguments in model-facing notices, not the task label shown in the UI. */
const NOTICE_LABEL_LIMIT = 80;

/** Matches the numeric suffix Pi appends to the parent ID for nested calls. */
const NESTED_CALL_ID_SUFFIX = /\/\d+$/;

interface ForegroundRaceState<T> {
	lastPartialResult: AgentToolResult<T> | undefined;
	foregroundSettled: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
	removeSignalListener: (() => void) | undefined;
}

/** Keeps Pi's nested calls synchronous unless the caller explicitly requests backgrounding. */
export function allowsBackgroundTransition(
	toolCallId: string,
	background: boolean | undefined,
	waitSeconds: number | undefined,
): boolean {
	return (
		background === true ||
		waitSeconds !== undefined ||
		!NESTED_CALL_ID_SUFFIX.test(toolCallId)
	);
}

/** Runs a tool execution with optional immediate, timed, or manual backgrounding. */
export async function runWithBackgroundSupport<T = unknown>(
	options: RunWithBackgroundSupportOptions<T>,
): Promise<AgentToolResult<T>> {
	validateWaitSeconds(options.waitSeconds);

	const runtimeEnv = options.env ?? processEnv;
	if (isChildAgentProcess(runtimeEnv)) {
		return runSynchronously(options);
	}
	if (!isInteractiveTuiSession(options.ctx)) {
		if (options.background === true || options.waitSeconds !== undefined) {
			throw new Error(
				`Background execution is not available for ${options.toolName} in non-interactive mode (background and wait_seconds are unsupported)`,
			);
		}
		return runSynchronously(options);
	}

	if (
		!allowsBackgroundTransition(
			options.toolCallId,
			options.background,
			options.waitSeconds,
		)
	) {
		return runSynchronously(options);
	}

	const coordinator = getBackgroundTaskCoordinator(options.pi);
	if (
		coordinator === undefined ||
		!coordinator.isEnabledForTool(options.toolName) ||
		options.signal?.aborted === true
	) {
		return runSynchronously(options);
	}

	if (options.background === true || options.waitSeconds === 0) {
		return runImmediateBackground(options, coordinator);
	}

	return runForegroundWithBackgroundFallback(options, coordinator);
}

function validateWaitSeconds(waitSeconds: number | undefined): void {
	if (waitSeconds === undefined) {
		return;
	}
	if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
		throw new Error(
			"Invalid wait_seconds: must be a non-negative finite number of seconds",
		);
	}
}

async function runSynchronously<T>(
	options: RunWithBackgroundSupportOptions<T>,
): Promise<AgentToolResult<T>> {
	const effectiveSignal = options.signal ?? new AbortController().signal;
	const forwardUpdate: AgentToolUpdateCallback<T> = (partial) => {
		options.onUpdate?.(partial);
	};
	return await options.executeTask(effectiveSignal, forwardUpdate);
}

function resolveWaitTimeoutMs<T>(
	options: RunWithBackgroundSupportOptions<T>,
	coordinator: BackgroundTaskCoordinator,
): number {
	if (options.waitSeconds !== undefined && options.waitSeconds > 0) {
		const rawMs = Math.round(options.waitSeconds * MILLISECONDS_PER_SECOND);
		return Math.max(1, Math.min(rawMs, MAX_TIMER_MILLISECONDS));
	}
	return coordinator.getWaitTimeoutMsForTool(options.toolName);
}

/** Starts immediate execution tracked by the interactive coordinator. */
function runImmediateBackground<T>(
	options: RunWithBackgroundSupportOptions<T>,
	coordinator: BackgroundTaskCoordinator,
): Promise<AgentToolResult<T>> {
	const taskAbortController = new AbortController();
	const handle = coordinator.registerImmediateBackgroundTask({
		toolCallId: options.toolCallId,
		toolName: options.toolName,
		label: options.label,
		abortController: taskAbortController,
	});
	return Promise.resolve(
		startImmediateBackgroundTask(options, handle, taskAbortController.signal)
			.started,
	);
}

/** Runs an immediate task once, reporting its handle and joinable settlement separately. */
export function startImmediateBackgroundTask<T>(
	options: RunWithBackgroundSupportOptions<T>,
	handle: BackgroundTaskHandle,
	taskSignal: AbortSignal,
): { started: AgentToolResult<T>; finished: Promise<void> } {
	const now = options.now ?? Date.now;
	const finished = startTaskPromise(options, taskSignal, () => {}).then(
		(result) =>
			settleBackgroundFromResult({ handle, taskSignal, now, options, result }),
		(error: unknown) =>
			settleBackgroundFromError({ handle, taskSignal, now, options, error }),
	);
	const started = formatBackgroundStart(options, {
		taskId: handle.taskId,
		toolName: options.toolName,
		label: options.label,
		reason: "explicit",
		elapsedMs: 0,
		lastPartialResult: undefined,
	});
	return { started, finished };
}

function resolveTimerFns<T>(options: RunWithBackgroundSupportOptions<T>): {
	readonly now: () => number;
	readonly setTimer: (
		handler: () => void,
		delayMs: number,
	) => ReturnType<typeof setTimeout>;
	readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
} {
	return {
		now: options.now ?? (() => Date.now()),
		setTimer:
			options.setTimer ??
			((handler: () => void, delayMs: number): ReturnType<typeof setTimeout> =>
				setTimeout(handler, delayMs)),
		clearTimer:
			options.clearTimer ??
			((timer: ReturnType<typeof setTimeout>): void => {
				clearTimeout(timer);
			}),
	};
}

function runForegroundWithBackgroundFallback<T>(
	options: RunWithBackgroundSupportOptions<T>,
	coordinator: BackgroundTaskCoordinator,
): Promise<AgentToolResult<T>> {
	const { now, setTimer, clearTimer } = resolveTimerFns(options);
	const waitMs = resolveWaitTimeoutMs(options, coordinator);
	const taskAbortController = new AbortController();
	const state: ForegroundRaceState<T> = {
		lastPartialResult: undefined,
		foregroundSettled: false,
		timer: undefined,
		removeSignalListener: undefined,
	};

	const cleanupForeground = createForegroundCleanup(state, clearTimer);

	const update: AgentToolUpdateCallback<T> = (partial) => {
		state.lastPartialResult = partial;
		if (!state.foregroundSettled) {
			options.onUpdate?.(partial);
		}
	};

	return new Promise<AgentToolResult<T>>((resolve, reject) => {
		let transitionToBackground: (reason: "timeout" | "manual") => void =
			() => {};
		const handle = coordinator.registerForegroundTask({
			toolCallId: options.toolCallId,
			toolName: options.toolName,
			label: options.label,
			abortController: taskAbortController,
			onBackgroundRequested: () => transitionToBackground("manual"),
		});
		transitionToBackground = createBackgroundTransition({
			options,
			taskAbortController,
			state,
			handle,
			now,
			cleanupForeground,
			resolve,
		});
		state.removeSignalListener = attachForegroundAbortListener(
			options.signal,
			taskAbortController,
		);
		if (waitMs > 0) {
			state.timer = setTimer(() => transitionToBackground("timeout"), waitMs);
		}
		attachRaceCompletion({
			options,
			taskAbortController,
			update,
			state,
			handle,
			now,
			cleanupForeground,
			resolve,
			reject,
		});
	});
}

function createForegroundCleanup<T>(
	state: ForegroundRaceState<T>,
	clearTimer: (timer: ReturnType<typeof setTimeout>) => void,
): () => void {
	return () => {
		if (state.timer !== undefined) {
			clearTimer(state.timer);
			state.timer = undefined;
		}
		state.removeSignalListener?.();
		state.removeSignalListener = undefined;
	};
}

function createBackgroundTransition<T>(params: {
	readonly options: RunWithBackgroundSupportOptions<T>;
	readonly taskAbortController: AbortController;
	readonly state: ForegroundRaceState<T>;
	readonly handle: ForegroundTaskHandle;
	readonly now: () => number;
	readonly cleanupForeground: () => void;
	readonly resolve: (value: AgentToolResult<T>) => void;
}): (reason: "timeout" | "manual") => void {
	return (reason) => {
		if (
			params.state.foregroundSettled ||
			params.options.signal?.aborted === true ||
			params.taskAbortController.signal.aborted ||
			!params.handle.moveToBackground(reason)
		) {
			return;
		}
		params.state.foregroundSettled = true;
		params.cleanupForeground();
		params.resolve(
			formatBackgroundStart(params.options, {
				taskId: params.handle.taskId,
				toolName: params.options.toolName,
				label: params.options.label,
				reason,
				elapsedMs: Math.max(0, params.now() - params.handle.startedAt),
				lastPartialResult: params.state.lastPartialResult,
			}),
		);
	};
}

function attachRaceCompletion<T>(params: {
	readonly options: RunWithBackgroundSupportOptions<T>;
	readonly taskAbortController: AbortController;
	readonly update: AgentToolUpdateCallback<T>;
	readonly state: ForegroundRaceState<T>;
	readonly handle: ForegroundTaskHandle;
	readonly now: () => number;
	readonly cleanupForeground: () => void;
	readonly resolve: (value: AgentToolResult<T>) => void;
	readonly reject: (reason?: unknown) => void;
}): void {
	startTaskPromise(
		params.options,
		params.taskAbortController.signal,
		params.update,
	).then(
		(result) => {
			if (!params.state.foregroundSettled) {
				params.state.foregroundSettled = true;
				params.cleanupForeground();
				params.handle.completeForeground();
				params.resolve(result);
				return;
			}
			settleBackgroundFromResult({
				handle: params.handle,
				taskSignal: params.taskAbortController.signal,
				now: params.now,
				options: params.options,
				result,
			});
		},
		(error: unknown) => {
			if (!params.state.foregroundSettled) {
				params.state.foregroundSettled = true;
				params.cleanupForeground();
				params.handle.completeForeground();
				params.reject(error);
				return;
			}
			settleBackgroundFromError({
				handle: params.handle,
				taskSignal: params.taskAbortController.signal,
				now: params.now,
				options: params.options,
				error,
			});
		},
	);
}

function attachForegroundAbortListener(
	callerSignal: AbortSignal | undefined,
	taskAbortController: AbortController,
): (() => void) | undefined {
	if (callerSignal === undefined) {
		return undefined;
	}
	const onAbort = (): void => {
		taskAbortController.abort();
	};
	callerSignal.addEventListener("abort", onAbort, { once: true });
	if (callerSignal.aborted) {
		onAbort();
	}
	return () => {
		callerSignal.removeEventListener("abort", onAbort);
	};
}

function startTaskPromise<T>(
	options: RunWithBackgroundSupportOptions<T>,
	taskSignal: AbortSignal,
	update: AgentToolUpdateCallback<T>,
): Promise<AgentToolResult<T>> {
	try {
		return Promise.resolve(options.executeTask(taskSignal, update));
	} catch (error) {
		return Promise.reject(error);
	}
}

function settleBackgroundFromResult<T>(params: {
	readonly handle: BackgroundTaskHandle;
	readonly taskSignal: AbortSignal;
	readonly now: () => number;
	readonly options: RunWithBackgroundSupportOptions<T>;
	readonly result: AgentToolResult<T>;
}): void {
	let status: BackgroundTaskTerminalStatus = "completed";
	if (params.taskSignal.aborted) {
		status = "aborted";
	} else if (params.result.isError === true) {
		status = "failed";
	}
	const errorText =
		status === "failed" ? extractResultText(params.result) : undefined;
	const outcome: BackgroundTaskOutcome<T> = {
		taskId: params.handle.taskId,
		toolName: params.options.toolName,
		label: params.options.label,
		status,
		durationMs: Math.max(0, params.now() - params.handle.startedAt),
		result: params.result,
		error: errorText,
	};
	params.handle.settleBackground(buildSettlement(params.options, outcome));
}

function settleBackgroundFromError<T>(params: {
	readonly handle: BackgroundTaskHandle;
	readonly taskSignal: AbortSignal;
	readonly now: () => number;
	readonly options: RunWithBackgroundSupportOptions<T>;
	readonly error: unknown;
}): void {
	const status: BackgroundTaskTerminalStatus = params.taskSignal.aborted
		? "aborted"
		: "failed";
	const errorText = formatError(params.error);
	const outcome: BackgroundTaskOutcome<T> = {
		taskId: params.handle.taskId,
		toolName: params.options.toolName,
		label: params.options.label,
		status,
		durationMs: Math.max(0, params.now() - params.handle.startedAt),
		result: undefined,
		error: errorText,
	};
	params.handle.settleBackground(buildSettlement(params.options, outcome));
}

function buildSettlement<T>(
	options: RunWithBackgroundSupportOptions<T>,
	result: BackgroundTaskOutcome<T>,
): BackgroundTaskSettlement {
	const outcome = {
		...result,
		label: truncateTextByCodeUnits(result.label, NOTICE_LABEL_LIMIT),
	};
	const payload = options.formatCallbackMessage
		? options.formatCallbackMessage(outcome)
		: defaultFormatCallbackMessage(outcome);
	return {
		status: outcome.status,
		durationMs: outcome.durationMs,
		content: payload.content,
		...(payload.summary === undefined ? {} : { summary: payload.summary }),
		...(outcome.error === undefined ? {} : { error: outcome.error }),
	};
}

function formatBackgroundStart<T>(
	options: RunWithBackgroundSupportOptions<T>,
	start: BackgroundStartInfo<T>,
): AgentToolResult<T> {
	const info = {
		...start,
		label: truncateTextByCodeUnits(start.label, NOTICE_LABEL_LIMIT),
	};
	if (options.formatBackgroundResult !== undefined) {
		return options.formatBackgroundResult(info);
	}
	return {
		content: [
			{
				type: "text",
				text: `Tool "${info.toolName}" (${info.label}) moved to background as task ${info.taskId} (${info.reason}).`,
			},
		],
		details: undefined as T,
	};
}

/** Formats a background task outcome into a callback payload, preserving any image parts. */
export function formatBackgroundCallbackPayload<T>(
	outcome: BackgroundTaskOutcome<T>,
	emptyFallback = "",
): BackgroundCallbackMessagePayload {
	const header = `[background:${outcome.taskId}] ${outcome.toolName} (${outcome.label}) ${outcome.status} in ${outcome.durationMs}ms`;
	const rawText =
		outcome.result !== undefined
			? extractResultText(outcome.result)
			: (outcome.error ?? "(no output)");
	const images =
		outcome.result !== undefined
			? outcome.result.content.filter((part) => part.type === "image")
			: [];
	if (images.length > 0) {
		const imageNote =
			images.length === 1 ? "(1 image)" : `(${images.length} images)`;
		const fallbackText = outcome.error ?? imageNote;
		const bodyText = rawText.length > 0 ? rawText : fallbackText;
		return {
			content: [{ type: "text", text: `${header}\n\n${bodyText}` }, ...images],
			summary: rawText.length > 0 ? `${rawText}\n${imageNote}` : fallbackText,
		};
	}
	const body =
		outcome.result !== undefined && rawText.length === 0
			? emptyFallback
			: rawText;
	return {
		content: body.length > 0 ? `${header}\n\n${body}` : header,
		summary: body,
	};
}

function defaultFormatCallbackMessage<T>(
	outcome: BackgroundTaskOutcome<T>,
): BackgroundCallbackMessagePayload {
	return formatBackgroundCallbackPayload(outcome);
}

/** Extracts joined text parts from an AgentToolResult without throwing on empty output. */
export function extractResultText(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
