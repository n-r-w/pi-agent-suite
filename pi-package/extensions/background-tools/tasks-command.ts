import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type {
	ActiveSubagentSummary,
	BackgroundTaskCoordinator,
	BackgroundTaskSnapshot,
} from "../../shared/background-tasks/contracts.ts";
import {
	abortActiveSubagents,
	listActiveSubagents,
} from "../../shared/background-tasks/coordinator.ts";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";

const COMMAND_NAME = "tasks";
const MILLISECONDS_PER_SECOND = 1_000;
const DURATION_DECIMALS = 1;

interface ShownSubagentTarget {
	readonly sessionId: number;
	readonly invocationId?: string | undefined;
}

type SelectOptionAction =
	| { readonly kind: "task"; readonly taskId: string }
	| {
			readonly kind: "subagent";
			readonly sessionId: number;
			readonly invocationId?: string | undefined;
	  }
	| {
			readonly kind: "all";
			readonly taskIds: readonly string[];
			readonly subagents: readonly ShownSubagentTarget[];
	  };

interface SelectOptionEntry {
	readonly label: string;
	readonly action: SelectOptionAction;
}

/** Registers the /tasks command for inspecting and stopping background tasks and subagents. */
export function registerTasksCommand(
	pi: ExtensionAPI,
	getCoordinator: () => BackgroundTaskCoordinator | undefined,
	now: () => number = () => Date.now(),
): void {
	pi.registerCommand(COMMAND_NAME, {
		description: "List and stop active background tasks and subagents",
		handler: async (_args, ctx) => {
			await handleTasksCommand(pi, ctx, getCoordinator(), now());
		},
	});
}

async function handleTasksCommand(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	coordinator: BackgroundTaskCoordinator | undefined,
	currentMs: number,
): Promise<void> {
	if (!ctx.hasUI) {
		return;
	}
	const tasks = (coordinator?.getSnapshot().tasks ?? []).filter(
		(task) => task.phase === "background",
	);
	const subagents = listActiveSubagents(pi);
	if (tasks.length === 0 && subagents.length === 0) {
		ctx.ui.notify("No active background tasks or subagents.", "info");
		return;
	}

	const entries = buildSelectEntries(tasks, subagents, currentMs);
	const choice = await ctx.ui.select(
		"Active background tasks & subagents (select to stop)",
		entries.map((entry) => entry.label),
	);
	if (choice === undefined) {
		return;
	}
	const selected = entries.find((entry) => entry.label === choice);
	if (selected === undefined) {
		return;
	}
	await applySelection(pi, ctx, coordinator, selected.action);
}

function buildSelectEntries(
	tasks: readonly BackgroundTaskSnapshot[],
	subagents: readonly ActiveSubagentSummary[],
	currentMs: number,
): SelectOptionEntry[] {
	const entries: SelectOptionEntry[] = [];
	for (const task of tasks) {
		const elapsed = formatDuration(currentMs - task.startedAt);
		entries.push({
			label: `[bg] ${task.taskId} · ${task.toolName} (${elapsed}) — ${normalizeTerminalDisplayText(task.label)}`,
			action: { kind: "task", taskId: task.taskId },
		});
	}
	for (const subagent of subagents) {
		const elapsed = formatDuration(currentMs - subagent.startedAtMs);
		entries.push({
			label: `[subagent] #${subagent.sessionId} · ${subagent.agentId} (${elapsed}) — ${normalizeTerminalDisplayText(subagent.taskName)}`,
			action: {
				kind: "subagent",
				sessionId: subagent.sessionId,
				...(subagent.invocationId === undefined
					? {}
					: { invocationId: subagent.invocationId }),
			},
		});
	}
	const total = tasks.length + subagents.length;
	if (total > 1) {
		entries.push({
			label: `Stop all (${total} active)`,
			action: {
				kind: "all",
				taskIds: tasks.map((task) => task.taskId),
				subagents: subagents.map((subagent) => ({
					sessionId: subagent.sessionId,
					...(subagent.invocationId === undefined
						? {}
						: { invocationId: subagent.invocationId }),
				})),
			},
		});
	}
	return entries;
}

async function applySelection(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	coordinator: BackgroundTaskCoordinator | undefined,
	action: SelectOptionAction,
): Promise<void> {
	if (action.kind === "task") {
		const stopped = coordinator?.abortTask(action.taskId) ?? false;
		ctx.ui.notify(
			stopped
				? `Stopped background task ${action.taskId}.`
				: `Background task ${action.taskId} is no longer running.`,
			stopped ? "info" : "warning",
		);
		return;
	}
	if (action.kind === "subagent") {
		const result = await abortSubagentTarget(pi, action);
		const stopped = result.kind === "stopped";
		ctx.ui.notify(
			stopped
				? `Stopped subagent #${action.sessionId}.`
				: `Subagent #${action.sessionId} is no longer active.`,
			stopped ? "info" : "warning",
		);
		return;
	}
	let stoppedTasks = 0;
	for (const taskId of action.taskIds) {
		if (coordinator?.abortTask(taskId) === true) {
			stoppedTasks += 1;
		}
	}
	const subagentResults = await Promise.all(
		action.subagents.map((subagent) => abortSubagentTarget(pi, subagent)),
	);
	const stoppedSubagents = subagentResults.reduce(
		(count, result) => count + result.stoppedSessionIds.length,
		0,
	);
	ctx.ui.notify(
		`Stopped ${stoppedTasks} background task(s) and ${stoppedSubagents} subagent(s).`,
		"info",
	);
}

function abortSubagentTarget(pi: ExtensionAPI, target: ShownSubagentTarget) {
	return abortActiveSubagents(pi, {
		sessionId: target.sessionId,
		...(target.invocationId === undefined
			? {}
			: { invocationId: target.invocationId }),
	});
}

function formatDuration(durationMs: number): string {
	const clamped = Math.max(0, durationMs);
	if (clamped < MILLISECONDS_PER_SECOND) {
		return `${Math.round(clamped)}ms`;
	}
	return `${(clamped / MILLISECONDS_PER_SECOND).toFixed(DURATION_DECIMALS)}s`;
}
