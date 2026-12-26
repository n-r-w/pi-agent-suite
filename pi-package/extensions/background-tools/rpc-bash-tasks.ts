import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	buildCallbackPayload,
	type RunWithBackgroundSupportOptions,
} from "../../shared/background-tasks/contracts.ts";
import type { RpcBackgroundSource } from "../../shared/background-tasks/rpc-contracts.ts";
import { getOrCreateRpcBackgroundCoordinator } from "../../shared/background-tasks/rpc-coordinator.ts";
import { startImmediateBackgroundTask } from "../../shared/background-tasks/runner.ts";

/** Adapts the native shell runner and result formatter to the shared RPC owner. */
export class RpcBashTasks {
	/** Session attachment, resolved without owning any Pi boundaries. */
	private source: RpcBackgroundSource | undefined;
	/** Task handles stay unique through continuations and session replacement. */
	private nextTaskNumber = 0;

	/** Joins the current RPC controller as a command source. */
	attach(pi: ExtensionAPI): void {
		this.source = getOrCreateRpcBackgroundCoordinator(pi).attach("command");
	}

	/** Launches immediately only on behalf of the actual live low-level run. */
	launch<T>(options: RunWithBackgroundSupportOptions<T>): AgentToolResult<T> {
		const runSignal = options.ctx.signal;
		if (!runSignal || runSignal.aborted || options.signal?.aborted) {
			throw new Error("RPC background bash requires an active Pi run");
		}
		const taskId = `bg-${this.nextTaskNumber + 1}`;
		let finished: Promise<void> | undefined;
		const ticket = this.source?.open(taskId, {
			runSignal,
			cleanup: () => finished,
		});
		if (!ticket || ticket.signal.aborted) {
			throw new Error("RPC background bash requires an active Pi run");
		}
		this.nextTaskNumber++;
		const execution = startImmediateBackgroundTask(
			options,
			{
				taskId,
				startedAt: Date.now(),
				settleBackground: (settlement) =>
					ticket.publish({
						type: "custom_message",
						...buildCallbackPayload(
							{ taskId, toolName: options.toolName, label: options.label },
							settlement,
						),
					}),
			},
			ticket.signal,
		);
		finished = execution.finished;
		finished.catch((error: unknown) => ticket.fail(error));
		return execution.started;
	}
}
