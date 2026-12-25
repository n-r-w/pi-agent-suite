import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	BoundaryResult,
	BoundaryState,
	CustomMessageEntryDraft,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { isAbortedAgentRun } from "../../shared/agent-end-state.ts";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundTaskResultDetails,
	type RunWithBackgroundSupportOptions,
} from "../../shared/background-tasks/contracts.ts";
import { startImmediateBackgroundTask } from "../../shared/background-tasks/runner.ts";

/** Owns admission and shell lifetimes for one low-level run. */
interface ActiveRun {
	/** Pi's signal, also used to verify that the launch belongs to this run. */
	readonly signal: AbortSignal;
	/** Cancels shells on session replacement or shutdown. */
	readonly cleanup: AbortController;
	/** Shell signal linked to both Pi and session cleanup. */
	readonly taskSignal: AbortSignal;
	/** Shell executions not yet finished. */
	readonly running: Set<Promise<void>>;
	/** Admission closes at low-level agent_end, even during the shell join. */
	accepting: boolean;
}

/** Owns RPC shell execution and pending delivery without using the interactive callback queue. */
export class RpcBashTasks {
	/** Current low-level run within the unsettled RPC request. */
	private run: ActiveRun | undefined;
	/** Undelivered results survive ordinary low-level recovery until RPC settlement. */
	private readonly completed: CustomMessageEntryDraft[] = [];
	/** Task handles stay unique through continuations and session replacement. */
	private nextTaskNumber = 0;

	/** Launches immediately only on behalf of the actual live low-level run. */
	launch<T>(options: RunWithBackgroundSupportOptions<T>): AgentToolResult<T> {
		const run = this.run;
		if (
			!run?.accepting ||
			options.ctx.signal !== run.signal ||
			run.taskSignal.aborted ||
			options.signal?.aborted
		) {
			throw new Error("RPC background bash requires an active Pi run");
		}

		const taskId = `bg-${++this.nextTaskNumber}`;
		const { started, finished } = startImmediateBackgroundTask(
			options,
			{
				taskId,
				startedAt: Date.now(),
				settleBackground: ({ content, status, durationMs, summary, error }) => {
					if (run.taskSignal.aborted) {
						return;
					}
					const details: BackgroundTaskResultDetails = {
						taskId,
						toolName: options.toolName,
						label: options.label,
						status,
						durationMs,
						...(summary === undefined ? {} : { summary }),
						...(error === undefined ? {} : { error }),
					};
					this.completed.push({
						type: "custom_message",
						customType: BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
						content,
						display: true,
						details,
					});
				},
			},
			run.taskSignal,
		);
		run.running.add(finished);
		finished.then(
			() => run.running.delete(finished),
			// Keep unexpected settlement errors observable by the join.
			() => undefined,
		);
		return started;
	}

	/** Binds execution to Pi boundaries; only agent_end may wait for a shell. */
	bind(pi: ExtensionAPI): void {
		pi.on("agent_start", (_event, ctx) => {
			if (ctx.mode === "rpc" && ctx.signal) {
				this.openRun(ctx.signal);
			}
		});
		pi.on("turn_end", (event) => {
			return event.toolResults.length > 0 ? this.drain(event) : undefined;
		});
		pi.on("agent_end", async (event) => {
			await this.join(isAbortedAgentRun(event));
		});
		pi.on("agent_before_settle", (event) => this.drain(event));
		pi.on("agent_settled", () => this.clear());
	}

	/** Discards pending results and cancels outstanding shell work. */
	clear(): void {
		this.run?.cleanup.abort();
		this.run = undefined;
		this.completed.length = 0;
	}

	/** Opens admission for a new low-level run, retaining undelivered results. */
	private openRun(signal: AbortSignal): void {
		const cleanup = new AbortController();
		this.run = {
			signal,
			cleanup,
			taskSignal: AbortSignal.any([signal, cleanup.signal]),
			running: new Set(),
			accepting: true,
		};
	}

	/** Joins while Pi's low-level abort signal still reaches all running shells. */
	private async join(aborted: boolean): Promise<void> {
		const run = this.run;
		if (!run) {
			return;
		}
		run.accepting = false;
		if (aborted) {
			run.cleanup.abort();
		}
		await Promise.all(run.running);
		if (this.run === run && run.taskSignal.aborted) {
			this.clear();
		}
	}

	/** Appends each batch once after prior proposals, only for a successful boundary. */
	private drain(event: BoundaryState): BoundaryResult | undefined {
		if (
			event.outcome !== "completed" ||
			this.run?.taskSignal.aborted ||
			this.completed.length === 0
		) {
			return undefined;
		}
		return {
			entries: [...event.entries, ...this.completed.splice(0)],
			continue: true,
		};
	}
}
