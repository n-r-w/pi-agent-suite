import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	ExtensionAPI,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type {
	ActiveSubagentSummary,
	BackgroundTaskCoordinator,
	BackgroundTaskSnapshot,
} from "../../shared/background-tasks/contracts.ts";
import {
	abortActiveSubagents,
	listActiveSubagents,
} from "../../shared/background-tasks/coordinator.ts";
import { isInteractiveTuiSession } from "../../shared/background-tasks/session-mode.ts";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";

/** Tool name registered for listing and stopping background tasks and subagents. */
export const BACKGROUND_TASKS_TOOL_NAME = "background_tasks";

const MILLISECONDS_PER_SECOND = 1_000;
const DURATION_DECIMALS = 1;

const BackgroundTasksParameters = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("stop")], {
		description:
			"Operation to perform: 'list' active background tasks and subagents, or 'stop' one or all.",
	}),
	task_id: Type.Optional(
		Type.String({
			description:
				"Background task ID to stop (for example 'bg-1') when action='stop'.",
		}),
	),
	session_id: Type.Optional(
		Type.Number({
			description:
				"Active subagent session ID to stop (for example 1) when action='stop'.",
		}),
	),
	all: Type.Optional(
		Type.Boolean({
			description:
				"When true with action='stop', stops all active background tasks and subagents.",
		}),
	),
});

interface BackgroundTasksArgs {
	readonly action: "list" | "stop";
	readonly task_id?: string | undefined;
	readonly session_id?: number | undefined;
	readonly all?: boolean | undefined;
}

/** Options for creating the unified background_tasks tool definition. */
export interface BackgroundTasksToolOptions {
	readonly pi: ExtensionAPI;
	readonly getCoordinator: () => BackgroundTaskCoordinator | undefined;
	readonly now?: (() => number) | undefined;
}

/** Creates the unified background_tasks tool for listing and stopping async work. */
export function createBackgroundTasksToolDefinition(
	options: BackgroundTasksToolOptions,
): ToolDefinition {
	const now = options.now ?? (() => Date.now());
	const definition: ToolDefinition<typeof BackgroundTasksParameters> = {
		name: BACKGROUND_TASKS_TOOL_NAME,
		label: "Background tasks",
		description:
			"List or stop running background tool tasks (bg-*) and active subagents (#sessionId). Use action='list' to inspect what is running, or action='stop' with exactly one of task_id, session_id, or all=true.",
		parameters: BackgroundTasksParameters,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(...args) {
			const [, rawParams, , , ctx] = args;
			if (ctx !== undefined && !isInteractiveTuiSession(ctx)) {
				return {
					content: [
						{
							type: "text",
							text: "Background tasks are not available in non-interactive mode.",
						},
					],
					details: { nonInteractive: true },
					isError: true,
				};
			}
			return executeBackgroundTasksTool(options, rawParams, now());
		},
		renderCall(args, theme) {
			return new Text(formatToolCallSummary(args, theme), 0, 0);
		},
		renderResult(result, renderOptions, theme) {
			return renderToolResultSummary(result, renderOptions.expanded, theme);
		},
	};
	return definition as unknown as ToolDefinition;
}

async function executeBackgroundTasksTool(
	options: BackgroundTasksToolOptions,
	rawParams: BackgroundTasksArgs,
	currentMs: number,
): Promise<AgentToolResult<unknown>> {
	const coordinator = options.getCoordinator();
	if (rawParams.action === "list") {
		return buildListResult(options.pi, coordinator, currentMs);
	}
	return executeStopAction(options.pi, coordinator, rawParams);
}

function buildListResult(
	pi: ExtensionAPI,
	coordinator: BackgroundTaskCoordinator | undefined,
	currentMs: number,
): AgentToolResult<unknown> {
	const tasks = (coordinator?.getSnapshot().tasks ?? []).filter(
		(task) => task.phase === "background",
	);
	const subagents = listActiveSubagents(pi);
	const payload = {
		tasks: tasks.map((task) => serializeBackgroundTask(task, currentMs)),
		subagents: subagents.map((subagent) =>
			serializeSubagent(subagent, currentMs),
		),
	};
	const lines: string[] = [];
	if (tasks.length === 0 && subagents.length === 0) {
		lines.push("No active background tasks or subagents.");
	} else {
		for (const task of tasks) {
			const elapsed = formatElapsed(currentMs - task.startedAt);
			lines.push(
				`[task] ${task.taskId} · ${task.toolName} (${elapsed}) — ${task.label}`,
			);
		}
		for (const subagent of subagents) {
			const elapsed = formatElapsed(currentMs - subagent.startedAtMs);
			lines.push(
				`[subagent] #${subagent.sessionId} · ${subagent.agentId} (${elapsed}) — ${subagent.taskName}`,
			);
		}
	}
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: payload,
	};
}

async function executeStopAction(
	pi: ExtensionAPI,
	coordinator: BackgroundTaskCoordinator | undefined,
	params: BackgroundTasksArgs,
): Promise<AgentToolResult<unknown>> {
	const targets = [
		params.task_id !== undefined,
		params.session_id !== undefined,
		params.all === true,
	];
	if (targets.filter(Boolean).length !== 1) {
		return errorResult(
			"action='stop' requires exactly one of task_id, session_id, or all=true.",
		);
	}
	if (params.task_id !== undefined) {
		return stopSingleTask(coordinator, params.task_id);
	}
	if (params.session_id !== undefined) {
		return stopSingleSubagent(pi, params.session_id);
	}

	const stoppedTasks = coordinator?.abortAll() ?? 0;
	const { stoppedSessionIds } = await abortActiveSubagents(pi, { all: true });
	const summary = `Stopped ${stoppedTasks} background task(s) and ${stoppedSessionIds.length} subagent(s).`;
	return {
		content: [{ type: "text", text: summary }],
		details: { stoppedTasks, stoppedSessionIds },
	};
}

function stopSingleTask(
	coordinator: BackgroundTaskCoordinator | undefined,
	rawTaskId: string,
): AgentToolResult<unknown> {
	const taskId = rawTaskId.trim();
	if (taskId.length === 0) {
		return errorResult("task_id must be a non-empty string.");
	}
	if (coordinator === undefined || !coordinator.abortTask(taskId)) {
		return errorResult(`Background task "${taskId}" is not running.`);
	}
	return {
		content: [{ type: "text", text: `Stopped background task ${taskId}.` }],
		details: { stoppedTaskId: taskId },
	};
}

async function stopSingleSubagent(
	pi: ExtensionAPI,
	sessionId: number,
): Promise<AgentToolResult<unknown>> {
	if (!Number.isInteger(sessionId) || sessionId <= 0) {
		return errorResult("session_id must be a positive integer.");
	}
	const result = await abortActiveSubagents(pi, { sessionId });
	if (result.kind === "not_found") {
		return errorResult(`Subagent #${sessionId} was not found.`);
	}
	if (result.kind === "already_terminal") {
		return errorResult(`Subagent #${sessionId} is already finished.`);
	}
	return {
		content: [{ type: "text", text: `Stopped subagent #${sessionId}.` }],
		details: { stoppedSessionIds: result.stoppedSessionIds },
	};
}

function errorResult(message: string): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: { error: message },
		isError: true,
	};
}

function serializeBackgroundTask(
	task: BackgroundTaskSnapshot,
	currentMs: number,
) {
	return {
		taskId: task.taskId,
		toolName: task.toolName,
		label: task.label,
		elapsedMs: Math.max(0, currentMs - task.startedAt),
	};
}

function serializeSubagent(subagent: ActiveSubagentSummary, currentMs: number) {
	return {
		sessionId: subagent.sessionId,
		agentId: subagent.agentId,
		taskName: subagent.taskName,
		elapsedMs: Math.max(0, currentMs - subagent.startedAtMs),
	};
}

function formatToolCallSummary(args: unknown, theme: Theme): string {
	const title = theme.fg("toolTitle", theme.bold(BACKGROUND_TASKS_TOOL_NAME));
	if (typeof args !== "object" || args === null) {
		return title;
	}
	const record = args as Record<string, unknown>;
	const action = record["action"];
	if (action === "list") {
		return `${title} ${theme.fg("muted", "list")}`;
	}
	if (action === "stop") {
		if (record["all"] === true) {
			return `${title} ${theme.fg("muted", "stop all")}`;
		}
		if (typeof record["task_id"] === "string") {
			return `${title} ${theme.fg("muted", `stop ${normalizeTerminalDisplayText(record["task_id"])}`)}`;
		}
		if (typeof record["session_id"] === "number") {
			return `${title} ${theme.fg("muted", `stop #${record["session_id"]}`)}`;
		}
		return `${title} ${theme.fg("muted", "stop")}`;
	}
	return title;
}

function renderToolResultSummary(
	result: AgentToolResult<unknown>,
	expanded: boolean,
	theme: Theme,
): Text {
	const rawText = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	const displayText = expanded
		? rawText
		: rawText
				.split("\n")
				.map((line) => normalizeTerminalDisplayText(line))
				.join("\n");
	const color = result.isError ? "error" : "toolOutput";
	return new Text(theme.fg(color, displayText || "(empty)"), 0, 0);
}

function formatElapsed(durationMs: number): string {
	const clamped = Math.max(0, durationMs);
	if (clamped < MILLISECONDS_PER_SECOND) {
		return `${Math.round(clamped)}ms`;
	}
	return `${(clamped / MILLISECONDS_PER_SECOND).toFixed(DURATION_DECIMALS)}s`;
}
