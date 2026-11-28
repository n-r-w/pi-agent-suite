import { describe, expect, test } from "bun:test";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	type ActiveSubagentSummary,
	RUN_SUBAGENT_ABORT_CHANNEL,
	RUN_SUBAGENT_LIST_CHANNEL,
} from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import { registerTasksCommand } from "./tasks-command.ts";

function createTasksCommandHarness(options: {
	readonly onSelect: (
		title: string,
		items: string[],
	) => Promise<string | undefined>;
	readonly initialSubagents: ActiveSubagentSummary[];
}) {
	const events = createEventBus();
	const commands = new Map<
		string,
		{
			readonly handler: (
				args: string,
				ctx: ExtensionCommandContext,
			) => Promise<void>;
		}
	>();
	const notifications: Array<{
		readonly message: string;
		readonly type: string;
	}> = [];
	const activeSubagents = [...options.initialSubagents];
	const abortedSubagentRequests: Array<{
		sessionId?: number;
		invocationId?: string;
		all?: boolean;
	}> = [];

	const pi = {
		events,
		on(): void {},
		sendMessage(): void {},
		registerCommand(
			name: string,
			spec: {
				readonly handler: (
					args: string,
					ctx: ExtensionCommandContext,
				) => Promise<void>;
			},
		): void {
			commands.set(name, spec);
		},
	} as unknown as ExtensionAPI;

	events.on(RUN_SUBAGENT_LIST_CHANNEL, (data: unknown) => {
		if (typeof data === "object" && data !== null && "sessions" in data) {
			for (const subagent of activeSubagents) {
				(data as { sessions: ActiveSubagentSummary[] }).sessions.push(subagent);
			}
		}
	});

	events.on(RUN_SUBAGENT_ABORT_CHANNEL, (data: unknown) => {
		if (typeof data === "object" && data !== null && "promise" in data) {
			const slot = data as {
				sessionId?: number;
				invocationId?: string;
				all?: boolean;
				promise: Promise<unknown>;
			};
			abortedSubagentRequests.push({
				...(slot.sessionId === undefined ? {} : { sessionId: slot.sessionId }),
				...(slot.invocationId === undefined
					? {}
					: { invocationId: slot.invocationId }),
				...(slot.all === undefined ? {} : { all: slot.all }),
			});
			if (slot.all === true) {
				const ids = activeSubagents.map((s) => s.sessionId);
				activeSubagents.length = 0;
				slot.promise = Promise.resolve({
					kind: ids.length > 0 ? "stopped" : "not_found",
					stoppedSessionIds: ids,
				});
				return;
			}
			const index = activeSubagents.findIndex(
				(s) => s.sessionId === slot.sessionId,
			);
			if (index >= 0) {
				const candidate = activeSubagents[index];
				if (
					slot.invocationId !== undefined &&
					candidate?.invocationId !== slot.invocationId
				) {
					slot.promise = Promise.resolve({
						kind: "already_terminal",
						stoppedSessionIds: [],
					});
					return;
				}
				const [removed] = activeSubagents.splice(index, 1);
				slot.promise = Promise.resolve({
					kind: "stopped",
					stoppedSessionIds: removed === undefined ? [] : [removed.sessionId],
				});
				return;
			}
			slot.promise = Promise.resolve({
				kind: "not_found",
				stoppedSessionIds: [],
			});
		}
	});

	const ctx = {
		hasUI: true,
		ui: {
			select: (title: string, items: string[]) =>
				options.onSelect(title, items),
			notify(message: string, type = "info"): void {
				notifications.push({ message, type });
			},
		},
	} as unknown as ExtensionCommandContext;

	const coordinator = getOrCreateBackgroundTaskCoordinator(pi);
	registerTasksCommand(
		pi,
		() => coordinator,
		() => 5_000,
	);

	const runTasks = async (): Promise<void> => {
		const cmd = commands.get("tasks");
		if (cmd === undefined) {
			throw new Error("expected /tasks command");
		}
		await cmd.handler(
			"",
			ctx as unknown as ExtensionContext as ExtensionCommandContext,
		);
	};

	return {
		coordinator,
		activeSubagents,
		abortedSubagentRequests,
		notifications,
		runTasks,
	};
}

describe("/tasks command", () => {
	test("Stop all only stops tasks and subagents that were shown when the menu opened", async () => {
		let bg3Controller!: AbortController;
		let handle1!: ReturnType<
			ReturnType<
				typeof getOrCreateBackgroundTaskCoordinator
			>["registerImmediateBackgroundTask"]
		>;
		let harnessRef!: ReturnType<typeof createTasksCommandHarness>;

		const harness = createTasksCommandHarness({
			initialSubagents: [
				{
					sessionId: 3,
					agentId: "Worker",
					taskName: "Shown subagent",
					startedAtMs: 1_000,
				},
			],
			onSelect: async (_title, items) => {
				// Before the user selects "Stop all", bg-1 settles, and bg-3 + #4 start.
				handle1.settleBackground({
					status: "completed",
					durationMs: 100,
					content: "done",
				});
				bg3Controller = new AbortController();
				harnessRef.coordinator.registerImmediateBackgroundTask({
					toolCallId: "tc-3",
					toolName: "bash",
					label: "late-task",
					abortController: bg3Controller,
				});
				harnessRef.activeSubagents.push({
					sessionId: 4,
					agentId: "Worker",
					taskName: "Late subagent",
					startedAtMs: 4_000,
				});

				return items.find((item) => item.startsWith("Stop all (3 active)"));
			},
		});
		harnessRef = harness;

		const bg1Controller = new AbortController();
		const bg2Controller = new AbortController();
		handle1 = harness.coordinator.registerImmediateBackgroundTask({
			toolCallId: "tc-1",
			toolName: "bash",
			label: "first-task",
			abortController: bg1Controller,
		});
		harness.coordinator.registerImmediateBackgroundTask({
			toolCallId: "tc-2",
			toolName: "bash",
			label: "second-task",
			abortController: bg2Controller,
		});

		await harness.runTasks();

		expect(bg2Controller.signal.aborted).toBe(true);
		expect(bg3Controller.signal.aborted).toBe(false);
		expect(harness.activeSubagents.map((s) => s.sessionId)).toEqual([4]);
		expect(harness.abortedSubagentRequests).toEqual([{ sessionId: 3 }]);
		expect(harness.notifications.at(-1)).toEqual({
			message: "Stopped 1 background task(s) and 1 subagent(s).",
			type: "info",
		});
	});

	test("selecting a shown task or subagent that finished before confirmation leaves newer work running", async () => {
		let lateController!: AbortController;
		let handle1!: ReturnType<
			ReturnType<
				typeof getOrCreateBackgroundTaskCoordinator
			>["registerImmediateBackgroundTask"]
		>;
		let selectMode: "task" | "subagent" = "task";
		let harnessRef!: ReturnType<typeof createTasksCommandHarness>;

		const harness = createTasksCommandHarness({
			initialSubagents: [
				{
					sessionId: 10,
					agentId: "Worker",
					taskName: "Shown subagent",
					startedAtMs: 1_000,
				},
			],
			onSelect: async (_title, items) => {
				if (selectMode === "task") {
					handle1.settleBackground({
						status: "completed",
						durationMs: 100,
						content: "done",
					});
					lateController = new AbortController();
					harnessRef.coordinator.registerImmediateBackgroundTask({
						toolCallId: "tc-late",
						toolName: "bash",
						label: "late-task",
						abortController: lateController,
					});
					return items.find((item) => item.includes("bg-1"));
				}
				// Finish shown subagent #10 and add late subagent #11 before selection.
				harnessRef.activeSubagents.splice(0, 1, {
					sessionId: 11,
					agentId: "Worker",
					taskName: "Late subagent",
					startedAtMs: 4_500,
				});
				return items.find((item) => item.includes("#10"));
			},
		});
		harnessRef = harness;

		handle1 = harness.coordinator.registerImmediateBackgroundTask({
			toolCallId: "tc-1",
			toolName: "bash",
			label: "finishes-early",
			abortController: new AbortController(),
		});

		await harness.runTasks();
		expect(lateController.signal.aborted).toBe(false);
		expect(harness.notifications.at(-1)).toEqual({
			message: "Background task bg-1 is no longer running.",
			type: "warning",
		});

		selectMode = "subagent";
		await harness.runTasks();
		expect(lateController.signal.aborted).toBe(false);
		expect(harness.activeSubagents.map((s) => s.sessionId)).toEqual([11]);
		expect(harness.notifications.at(-1)).toEqual({
			message: "Subagent #10 is no longer active.",
			type: "warning",
		});
	});

	test("does not stop a steered continuation under the same sessionId with a new invocationId", async () => {
		let harnessRef!: ReturnType<typeof createTasksCommandHarness>;
		let selectChoice: "all" | "single" = "all";

		const harness = createTasksCommandHarness({
			initialSubagents: [
				{
					sessionId: 1,
					invocationId: "inv-1a",
					agentId: "Worker",
					taskName: "First run",
					startedAtMs: 1_000,
				},
				{
					sessionId: 2,
					invocationId: "inv-2",
					agentId: "Worker",
					taskName: "Sibling run",
					startedAtMs: 2_000,
				},
			],
			onSelect: async (_title, items) => {
				if (selectChoice === "all") {
					// Session #1 completes and restarts via subagent_steer with the same sessionId and new invocationId.
					const idx = harnessRef.activeSubagents.findIndex(
						(s) => s.sessionId === 1,
					);
					if (idx >= 0) {
						harnessRef.activeSubagents[idx] = {
							sessionId: 1,
							invocationId: "inv-1b",
							agentId: "Worker",
							taskName: "Steered run",
							startedAtMs: 4_500,
						};
					}
					return items.find((item) => item.startsWith("Stop all (3 active)"));
				}

				const idx = harnessRef.activeSubagents.findIndex(
					(s) => s.sessionId === 1,
				);
				if (idx >= 0) {
					harnessRef.activeSubagents[idx] = {
						sessionId: 1,
						invocationId: "inv-1c",
						agentId: "Worker",
						taskName: "Second steered run",
						startedAtMs: 4_800,
					};
				}
				return items.find((item) => item.includes("#1"));
			},
		});
		harnessRef = harness;

		const bg1Controller = new AbortController();
		harness.coordinator.registerImmediateBackgroundTask({
			toolCallId: "tc-bg-1",
			toolName: "bash",
			label: "shown-bg",
			abortController: bg1Controller,
		});

		await harness.runTasks();
		expect(bg1Controller.signal.aborted).toBe(true);
		expect(harness.activeSubagents).toEqual([
			{
				sessionId: 1,
				invocationId: "inv-1b",
				agentId: "Worker",
				taskName: "Steered run",
				startedAtMs: 4_500,
			},
		]);
		expect(harness.abortedSubagentRequests).toEqual([
			{ sessionId: 1, invocationId: "inv-1a" },
			{ sessionId: 2, invocationId: "inv-2" },
		]);
		expect(harness.notifications.at(-1)).toEqual({
			message: "Stopped 1 background task(s) and 1 subagent(s).",
			type: "info",
		});

		selectChoice = "single";
		await harness.runTasks();
		expect(harness.activeSubagents).toEqual([
			{
				sessionId: 1,
				invocationId: "inv-1c",
				agentId: "Worker",
				taskName: "Second steered run",
				startedAtMs: 4_800,
			},
		]);
		expect(harness.abortedSubagentRequests.at(-1)).toEqual({
			sessionId: 1,
			invocationId: "inv-1b",
		});
		expect(harness.notifications.at(-1)).toEqual({
			message: "Subagent #1 is no longer active.",
			type: "warning",
		});
	});
});
