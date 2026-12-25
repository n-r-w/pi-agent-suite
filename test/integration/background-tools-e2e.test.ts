import { describe, expect, test } from "bun:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	assistantTextMessage,
	assistantToolCallMessage,
	type BackgroundE2EHarness,
	type BackgroundE2ESandboxOptions,
	createDeferred,
	extractBackgroundResultMessages,
	extractSubagentFeedbackMessages,
	fastBashCommand,
	gateBashCommand,
	prepareBackgroundE2ESandbox,
} from "../support/background-tools-fakes.ts";

const E2E_TIMEOUT_MS = 12_000;
const FAST_FAIL_TIMEOUT_MS = 2_500;
const CTRL_B_LEGACY = "\x02";
const CTRL_B_KITTY_PRESS = "\x1b[98;5u";
const CTRL_B_KITTY_RELEASE = "\x1b[98;5:3u";
const NON_CTRL_B_KEY = "a";
const CTRL_C_KEY = "\x03";
const SESSION_ID_FALLBACK_PATTERN = /sessionId"?\s*:\s*(\d+)/;

async function withSandbox(
	options: Omit<BackgroundE2ESandboxOptions, "previousPath">,
	run: (harness: BackgroundE2EHarness) => Promise<void>,
): Promise<void> {
	const savedEnv = {
		PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
		PI_AGENT_SUITE_DIR: process.env["PI_AGENT_SUITE_DIR"],
		PI_AGENT_SUITE_CHILD_AGENT_PROCESS:
			process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"],
		PATH: process.env["PATH"],
	};
	const sandbox = await prepareBackgroundE2ESandbox({
		...options,
		...(savedEnv.PATH === undefined ? {} : { previousPath: savedEnv.PATH }),
	});
	for (const [key, value] of Object.entries(sandbox.envOverrides)) {
		process.env[key] = value;
	}
	if (!options.childAgentProcess) {
		delete process.env["PI_AGENT_SUITE_CHILD_AGENT_PROCESS"];
	}
	let harness: BackgroundE2EHarness | undefined;
	try {
		harness = await sandbox.startSession();
		await run(harness);
	} finally {
		try {
			if (harness !== undefined) {
				await harness.shutdownAndDispose();
			} else {
				await sandbox.disposeTempOnly();
			}
		} finally {
			for (const [key, prev] of Object.entries(savedEnv)) {
				if (prev === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = prev;
				}
			}
		}
	}
}

function countSettled(harness: BackgroundE2EHarness): number {
	return harness.events.filter((event) => event.type === "agent_settled")
		.length;
}

function findToolEndEvents(
	harness: BackgroundE2EHarness,
	toolName?: string,
): Extract<AgentSessionEvent, { type: "tool_execution_end" }>[] {
	return harness.events.flatMap((event) => {
		if (
			event.type === "tool_execution_end" &&
			(toolName === undefined || event.toolName === toolName)
		) {
			return [event];
		}
		return [];
	});
}

function extractResultText(result: unknown): string {
	if (typeof result !== "object" || result === null) {
		return "";
	}
	const content = Reflect.get(result, "content");
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.flatMap((part) => {
			if (
				typeof part === "object" &&
				part !== null &&
				Reflect.get(part, "type") === "text" &&
				typeof Reflect.get(part, "text") === "string"
			) {
				return [Reflect.get(part, "text") as string];
			}
			return [];
		})
		.join("\n");
}

function extractSessionIdFromSubagentResult(result: unknown): number {
	if (typeof result === "object" && result !== null) {
		const details = Reflect.get(result, "details");
		if (
			typeof details === "object" &&
			details !== null &&
			typeof Reflect.get(details, "sessionId") === "number"
		) {
			return Reflect.get(details, "sessionId") as number;
		}
	}
	const text = extractResultText(result);
	try {
		const parsed: unknown = JSON.parse(text);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			typeof Reflect.get(parsed, "sessionId") === "number"
		) {
			return Reflect.get(parsed, "sessionId") as number;
		}
	} catch {
		// Fall through to pattern scan.
	}
	const match = SESSION_ID_FALLBACK_PATTERN.exec(text);
	return match?.[1] !== undefined ? Number(match[1]) : 1;
}

function findLastBranchIndex(
	harness: BackgroundE2EHarness,
	predicate: (
		entry: ReturnType<
			BackgroundE2EHarness["sessionManager"]["getBranch"]
		>[number],
	) => boolean,
): number {
	const branch = harness.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		if (entry !== undefined && predicate(entry)) {
			return index;
		}
	}
	return -1;
}

test.each([
	{ name: "defaultTools", defaultTools: ["read"] },
	{ name: "--tools -bash", tools: ["-bash"] },
	{ name: "--exclude-tools bash", excludeTools: ["bash"] },
])("the bash override respects $name", async ({
	name: _name,
	...selection
}) => {
	await withSandbox(
		{
			...selection,
			onStreamCall: ({ model }) => assistantTextMessage(model, "Still idle"),
		},
		async ({ session }) => {
			expect(session.getActiveToolNames()).toContain("read");
			expect(session.getActiveToolNames()).not.toContain("bash");
		},
	);
});

test.each(["timeout", "shortcut", "explicit"] as const)(
	"nested bash waits for its result unless it opts into backgrounding ($0)",
	async (mode) => {
		let command = "";
		await withSandbox(
			{
				tools: ["bash", "outer"],
				backgroundToolsConfig: {
					waitTimeoutSeconds: mode === "timeout" ? 0.1 : 0,
				},
				extensionFactory: (pi) =>
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Call bash",
						parameters: Type.Object({}),
						async execute(_id, _args, signal, _update, ctx) {
							const { result } = await ctx.executeTool(
								"bash",
								{
									command,
									...(mode === "explicit" ? { background: true } : {}),
								},
								signal === undefined ? {} : { signal },
							);
							return result;
						},
					}),
				onStreamCall: ({ model, callIndex }) =>
					callIndex === 0
						? assistantToolCallMessage(model, [
								{ id: "parent", name: "outer", arguments: {} },
							])
						: assistantTextMessage(model, "Done"),
			},
			async (harness) => {
				command = gateBashCommand(
					harness.sandbox.controlServer.controlUrl,
					"nested",
					{ stdout: "nested-output" },
				);
				const running = harness.promptWithTimeout(
					"Run nested bash",
					FAST_FAIL_TIMEOUT_MS,
				);
				try {
					await harness.sandbox.controlServer.waitForGateStarted(
						"nested",
						FAST_FAIL_TIMEOUT_MS,
					);
					if (mode === "explicit") {
						await running;
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(0);
					} else if (mode === "shortcut") {
						expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(false);
					} else {
						await Bun.sleep(200);
						expect(findToolEndEvents(harness, "outer")).toHaveLength(0);
					}
				} finally {
					harness.sandbox.controlServer.releaseGate("nested");
					await running;
				}
				if (mode === "explicit") {
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				} else {
					expect(
						extractResultText(findToolEndEvents(harness, "outer")[0]?.result),
					).toContain("nested-output");
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				}
			},
		);
	},
	E2E_TIMEOUT_MS,
);

describe("Tier 1: F1 Immediate & Wait-Timeout Background Transition (bash)", () => {
	test.each([false, true])(
		"F1.T1.1 background bash finishes after navigating away: %s",
		async (navigateAway) => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t1-1"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout(
						"run background",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					const toolEnds = findToolEndEvents(harness, "bash");
					expect(toolEnds).toHaveLength(1);
					expect(toolEnds[0]?.isError).toBe(false);
					const start = extractResultText(toolEnds[0]?.result);
					expect(start).toContain("bg-1");
					expect(start.split("\n")).toHaveLength(1);

					if (navigateAway) {
						const origin = harness.sessionManager.getLeafId();
						const user = harness.sessionManager
							.getBranch()
							.find((e) => e.type === "message" && e.message.role === "user");
						if (!user || !origin) {
							throw new Error("missing command branch");
						}
						await harness.session.navigateTree(user.id);
						harness.sandbox.controlServer.releaseGate("f1-t1-1", "done");
						await harness.waitForStatusWidget(
							(lines) => lines.length === 0,
							FAST_FAIL_TIMEOUT_MS,
						);
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(0);
						expect(harness.streamCalls()).toBe(2);
						await harness.session.navigateTree(origin);
						await harness.promptWithTimeout("continue", FAST_FAIL_TIMEOUT_MS);
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(0);
						return;
					}
					harness.sandbox.controlServer.releaseGate("f1-t1-1", "done");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T1.2 bash with wait_seconds: 0 transitions immediately to background",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t1-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t1-2"),
										wait_seconds: 0,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("run wait 0", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t1-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					harness.sandbox.controlServer.releaseGate("f1-t1-2", "ok");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T1.3 bash with wait_seconds threshold transitions slow command to background",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t1-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t1-3"),
										wait_seconds: 0.15,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("run slow", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t1-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					harness.sandbox.controlServer.releaseGate("f1-t1-3", "ok");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("bash");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T1.4 config waitTimeoutSeconds auto-backgrounds slow bash without explicit tool arg",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 0.15 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t1-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t1-4"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("auto timeout", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t1-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					harness.sandbox.controlServer.releaseGate("f1-t1-4", "ok");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T1.5 fast bash command finishing before wait_seconds completes synchronously",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t1-5",
									name: "bash",
									arguments: {
										command: fastBashCommand("FAST_SYNC_MARKER"),
										wait_seconds: 2,
									},
								},
							]);
						}
						return assistantTextMessage(model, "sync-done");
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("run fast", FAST_FAIL_TIMEOUT_MS);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					const toolEnds = findToolEndEvents(harness, "bash");
					expect(toolEnds).toHaveLength(1);
					expect(toolEnds[0]?.isError).toBe(false);
					expect(extractResultText(toolEnds[0]?.result)).toContain(
						"FAST_SYNC_MARKER",
					);
					expect(countSettled(harness)).toBe(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F2 Long-Running Package Tools Background Support", () => {
	test(
		"F2.T1.1 consult_advisor with background: true runs in background and wakes session",
		async () => {
			await withSandbox(
				{
					enableConsultAdvisor: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t1-1",
									name: "consult_advisor",
									arguments: {
										question: "Analyze architecture",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "advisor-background-answer",
						gateKey: "advisor-1",
					});
					await harness.promptWithTimeout("ask advisor", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"advisor-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("advisor-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("consult_advisor");
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
					const advText = `${callbacks[0]?.content ?? ""}\n${String(callbacks[0]?.details?.["summary"] ?? "")}`;
					expect(advText).toContain("advisor-background-answer");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T1.2 describe_image (vision) with background: true completes via callback",
		async () => {
			await withSandbox(
				{
					enableVision: true,
					onStreamCall: ({ callIndex, model, imagePath }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t1-2",
									name: "describe_image",
									arguments: {
										image_path: imagePath,
										prompt: "Describe image",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["describe_image"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "vision-description",
						gateKey: "vision-1",
					});
					await harness.promptWithTimeout("describe", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"vision-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("vision-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("describe_image");
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
					const visionText = `${callbacks[0]?.content ?? ""}\n${String(callbacks[0]?.details?.["summary"] ?? "")}`;
					expect(visionText).toContain("vision-description");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T1.3 convene_council with background: true runs participants in background",
		async () => {
			await withSandbox(
				{
					enableCouncil: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t1-3",
									name: "convene_council",
									arguments: {
										question: "Evaluate approach",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["convene_council"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "council-1",
						councilConsensus: true,
					});
					harness.sandbox.controlServer.enqueueWorkerPlan({
						councilConsensus: true,
					});
					for (let i = 0; i < 6; i += 1) {
						harness.sandbox.controlServer.enqueueWorkerPlan({
							councilConsensus: true,
						});
					}
					await harness.promptWithTimeout("convene", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"council-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("council-1");
					await harness.waitForSettledCount(2, 6_000);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("convene_council");
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T1.4 mcp__* (mcp-wrapper stdio tool) with background: true completes via callback",
		async () => {
			await withSandbox(
				{
					enableMcp: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t1-4",
									name: "fake_slow",
									arguments: {
										key: "mcp-gate-1",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["fake_slow"],
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("run mcp", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"mcp-gate-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("mcp-gate-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("fake_slow");
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T1.5 interactive root session hides subagent_wait while subagent_start wakes up and subagent_query runs in background",
		async () => {
			let startedSessionId = 1;
			const observedToolLists: (readonly string[])[] = [];
			await withSandbox(
				{
					backgroundToolsConfig: {
						tools: { subagent_query: { enabled: true } },
					},
					onStreamCall: ({ callIndex, model, toolNames }) => {
						observedToolLists.push(toolNames);
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-start",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Worker job",
										prompt: "Run slow task",
									},
								},
							]);
						}
						if (callIndex === 1) {
							return assistantTextMessage(model, "waiting-for-subagent-wakeup");
						}
						if (callIndex === 2) {
							return assistantTextMessage(model, "subagent-wakeup-ack");
						}
						if (callIndex === 3) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-query",
									name: "subagent_query",
									arguments: {
										sessionId: startedSessionId,
										question: "Summarize output",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["subagent_start", "subagent_query"],
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.getActiveToolNames()).not.toContain(
						"subagent_wait",
					);
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "subagent-1",
						replyText: "subagent-complete",
					});
					await harness.promptWithTimeout(
						"start and wait",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"subagent-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					const startEnd = findToolEndEvents(harness, "subagent_start")[0];
					startedSessionId = extractSessionIdFromSubagentResult(
						startEnd?.result,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						0,
					);
					expect(
						observedToolLists.every(
							(names) => !names.includes("subagent_wait"),
						),
					).toBe(true);

					harness.sandbox.controlServer.releaseGate("subagent-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						1,
					);

					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "query-bg-answer",
						gateKey: "query-gate-1",
					});
					await harness.promptWithTimeout(
						"query subagent",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"query-gate-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					harness.sandbox.controlServer.releaseGate("query-gate-1");
					await harness.waitForSettledCount(4, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(
						callbacks.some(
							(msg) => msg.details?.["toolName"] === "subagent_query",
						),
					).toBe(true);
					const queryCallback = callbacks.find(
						(msg) => msg.details?.["toolName"] === "subagent_query",
					);
					const queryText = `${queryCallback?.content ?? ""}\n${String(queryCallback?.details?.["summary"] ?? "")}`;
					expect(queryText).toContain("query-bg-answer");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F3 Interactive Ctrl+B Shortcut & Status Panel", () => {
	test(
		"F3.T1.1 legacy Ctrl+B (\\x02) backgrounds active foreground bash and consumes key",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t1-1"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					const promptPromise = harness.promptWithTimeout(
						"run foreground",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					const consumed = harness.ui.pressTerminalKey(CTRL_B_LEGACY);
					expect(consumed).toBe(true);
					await promptPromise;
					expect(harness.session.isIdle).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("f3-t1-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T1.2 Kitty CSI-u Ctrl+B press (\\x1b[98;5u) backgrounds active foreground bash",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t1-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t1-2"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					const promptPromise = harness.promptWithTimeout(
						"run foreground",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t1-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					const consumed = harness.ui.pressTerminalKey(CTRL_B_KITTY_PRESS);
					expect(consumed).toBe(true);
					await promptPromise;
					expect(harness.session.isIdle).toBe(true);

					harness.sandbox.controlServer.releaseGate("f3-t1-2");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T1.3 session-status-panel widget displays active background tasks and clears on completion",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t1-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t1-3"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("run bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t1-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					const activeLines =
						harness.ui.refreshWidget("session-status-panel") ??
						harness.ui.widgets.get("session-status-panel") ??
						[];
					expect(activeLines.length).toBeGreaterThan(0);

					harness.sandbox.controlServer.releaseGate("f3-t1-3");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const clearedLines =
						harness.ui.refreshWidget("session-status-panel") ??
						harness.ui.widgets.get("session-status-panel") ??
						[];
					expect(clearedLines).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T1.4 Ctrl+B backgrounds multiple concurrent active foreground tools",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-multi-bash-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-multi-bash-1"),
									},
								},
								{
									id: "f3-multi-bash-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-multi-bash-2"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					const promptPromise = harness.promptWithTimeout(
						"run parallel",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-multi-bash-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-multi-bash-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(true);
					await promptPromise;
					expect(harness.session.isIdle).toBe(true);

					harness.sandbox.controlServer.releaseGate("f3-multi-bash-1");
					harness.sandbox.controlServer.releaseGate("f3-multi-bash-2");
					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length >= 2,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(
						extractBackgroundResultMessages(harness.session).length,
					).toBeGreaterThanOrEqual(2);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T1.5 Ctrl+B backgrounds an active foreground package tool (consult_advisor)",
		async () => {
			await withSandbox(
				{
					enableConsultAdvisor: true,
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t1-5",
									name: "consult_advisor",
									arguments: { question: "Long analysis" },
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "advisor-after-ctrl-b",
						gateKey: "f3-pkg-adv",
					});
					const promptPromise = harness.promptWithTimeout(
						"ask advisor",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-pkg-adv",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(true);
					await promptPromise;
					expect(harness.session.isIdle).toBe(true);

					harness.sandbox.controlServer.releaseGate("f3-pkg-adv");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("consult_advisor");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F4 Non-Blocking Turn End & Concurrent User Messaging", () => {
	test(
		"F4.T1.1 Turn 1 completes (agent_end + agent_settled + isIdle) while background bash runs",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t1-1"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `turn-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("launch", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					expect(harness.session.isStreaming).toBe(false);
					expect(
						harness.events.some((event) => event.type === "agent_end"),
					).toBe(true);
					expect(countSettled(harness)).toBe(1);

					harness.sandbox.controlServer.releaseGate("f4-t1-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T1.2 session.prompt accepts new user message immediately while background bash runs",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t1-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t1-2"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("turn 1", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t1-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout(
						"turn 2 user msg",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(2);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("f4-t1-2");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T1.3 multiple sequential user turns complete before long-running background task finishes",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t1-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t1-3"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("turn 1", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t1-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("turn 2", FAST_FAIL_TIMEOUT_MS);
					await harness.promptWithTimeout("turn 3", FAST_FAIL_TIMEOUT_MS);
					await harness.promptWithTimeout("turn 4", FAST_FAIL_TIMEOUT_MS);
					expect(countSettled(harness)).toBe(4);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					harness.sandbox.controlServer.releaseGate("f4-t1-3");
					await harness.waitForSettledCount(5, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each(["deliver", "clear", "clear then switch session"])(
		"queued draft and bash callback: %s",
		async (action) => {
			const streamHold = createDeferred<void>();
			const streamEntered = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t1-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t1-4"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							streamEntered.resolve();
							await streamHold.promise;
							return assistantTextMessage(model, "turn-2-streamed");
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("turn 1", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t1-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"turn 2",
						FAST_FAIL_TIMEOUT_MS,
					);
					await streamEntered.promise;
					const followUpPromise = harness.promptWithTimeout(
						"queued follow-up",
						FAST_FAIL_TIMEOUT_MS,
						{ streamingBehavior: "followUp" },
					);
					try {
						await followUpPromise;
						harness.sandbox.controlServer.releaseGate("f4-t1-4");
						await harness.waitForStatusWidget(
							(lines) => lines.length === 0,
							FAST_FAIL_TIMEOUT_MS,
						);
						if (action !== "deliver") {
							expect(harness.session.clearQueue().followUp).toEqual([
								"queued follow-up",
							]);
						}
					} finally {
						streamHold.resolve();
						await turn2;
					}
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						action === "deliver" ? 1 : 0,
					);
					if (action === "clear then switch session") {
						await harness.session.extensionRunner.emit({
							type: "session_shutdown",
							reason: "new",
						});
						await harness.session.extensionRunner.emit({
							type: "session_start",
							reason: "new",
						});
					}
					await harness.promptWithTimeout("next prompt", FAST_FAIL_TIMEOUT_MS);
					const results = extractBackgroundResultMessages(harness.session);
					expect(results).toHaveLength(
						action === "clear then switch session" ? 0 : 1,
					);
					if (results.length > 0) {
						expect(results[0]?.content).toContain("gate-finished");
						await harness.promptWithTimeout(
							"another prompt",
							FAST_FAIL_TIMEOUT_MS,
						);
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(1);
					}
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T1.5 Turn 1 finishes in interactive mode while subagent_start child remains active and accepts user messaging",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-sub-start",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Async job",
										prompt: "Work",
									},
								},
							]);
						}
						return assistantTextMessage(model, `turn-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f4-sub-gate",
						replyText: "finished",
					});
					await harness.promptWithTimeout(
						"start child job",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(findToolEndEvents(harness, "subagent_start")[0]?.isError).toBe(
						false,
					);
					expect(harness.session.isIdle).toBe(true);

					await harness.promptWithTimeout(
						"user check-in",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(2);

					harness.sandbox.controlServer.releaseGate("f4-sub-gate");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F5 Callback Delivery & Session Wakeup", () => {
	test(
		"F5.T1.1 successful background bash completion wakes idle session with status completed",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t1-1", {
											stdout: "BUILD_OK",
										}),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `wakeup-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(1);
					harness.sandbox.controlServer.releaseGate("f5-t1-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
					expect(harness.streamCalls()).toBe(3);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F5.T1.2 failed background bash (non-zero exit) delivers status failed and wakes session",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t1-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t1-2", {
											exitCode: 2,
											stdout: "FAIL_OUTPUT",
										}),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `handled-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout(
						"start failing",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-t1-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("f5-t1-2");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("failed");
					expect(harness.session.isIdle).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"background output appears in chat and in the next model request without a separate notice",
		async () => {
			const turn2Started = createDeferred<void>();
			const turn2Hold = createDeferred<void>();
			const output = "output from the background command";
			let callbackVisible = () => false;
			let reachedNextRequest = false;
			await withSandbox(
				{
					onStreamCall: async ({ callIndex, model, controlUrl, messages }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t1-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t1-3", {
											stdout: output,
										}),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await turn2Hold.promise;
							return assistantToolCallMessage(model, [
								{
									id: "f5-t1-3-foreground",
									name: "bash",
									arguments: { command: "printf foreground" },
								},
							]);
						}
						if (callIndex === 3) {
							reachedNextRequest =
								callbackVisible() &&
								messages.some(
									(message) =>
										message.role === "user" &&
										Array.isArray(message.content) &&
										message.content.some(
											(part) =>
												part.type === "text" &&
												part.text.endsWith(`\n\n${output}`),
										),
								);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					callbackVisible = () =>
						harness.sessionManager
							.getBranch()
							.some(
								(entry) =>
									entry.type === "custom_message" &&
									entry.customType === "background-task-result" &&
									entry.display,
							);
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-t1-3",
						FAST_FAIL_TIMEOUT_MS,
					);

					const turn2 = harness.promptWithTimeout(
						"active streaming turn",
						FAST_FAIL_TIMEOUT_MS,
					);
					try {
						await turn2Started.promise;
						const earlierNotices = [...harness.ui.notifications];
						harness.sandbox.controlServer.releaseGate("f5-t1-3");
						await harness.waitForStatusWidget(
							(lines) => lines.length === 0,
							FAST_FAIL_TIMEOUT_MS,
						);
						expect(harness.session.isStreaming).toBe(true);
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(0);
						expect(harness.ui.notifications).toEqual(earlierNotices);
					} finally {
						turn2Hold.resolve();
						await turn2;
					}
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
					expect(reachedNextRequest).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each(["tui", "rpc", "print"] as const)(
		"F5.T1.4 idle root records child completion in %s mode",
		async (uiMode) => {
			await withSandbox(
				{
					uiMode,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-sub-1",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Background check",
										prompt: "Run worker",
									},
								},
							]);
						}
						return assistantTextMessage(model, `root-reply-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f5-sub-gate",
						replyText: "subagent-wakeup-result",
					});
					await harness.promptWithTimeout(
						"start subagent",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(1);
					expect(harness.session.isIdle).toBe(true);

					harness.sandbox.controlServer.releaseGate("f5-sub-gate");
					if (uiMode !== "tui") {
						await harness.waitForEvent(
							() =>
								extractSubagentFeedbackMessages(harness.session).length === 1,
							FAST_FAIL_TIMEOUT_MS,
						);
						expect(harness.session.isIdle).toBe(true);
						expect(harness.streamCalls()).toBe(2);
						return;
					}
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						1,
					);
					expect(harness.streamCalls()).toBe(3);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F5.T1.5 multiple background tasks finishing back-to-back deliver all callbacks without drops",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-multi-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-multi-1"),
										background: true,
									},
								},
								{
									id: "f5-multi-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-multi-2"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `synth-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("launch two", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-multi-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-multi-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("f5-multi-1");
					harness.sandbox.controlServer.releaseGate("f5-multi-2");
					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length === 2,
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.waitForEvent(
						() => harness.session.isIdle && countSettled(harness) >= 2,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						2,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F6 Escape Abort, run-subagent Escape Preservation & Shutdown Cleanup", () => {
	test(
		"F6.T1.1 session.abort() aborts running background bash tasks (abortOnEscape: true)",
		async () => {
			const activeRunStarted = createDeferred<void>();
			const activeRunHold = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape: true },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-t1-1"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							activeRunStarted.resolve();
							await new Promise<void>((resolve) => {
								if (signal?.aborted) {
									resolve();
									return;
								}
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
								activeRunHold.promise.then(resolve);
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"next turn",
						FAST_FAIL_TIMEOUT_MS,
					);
					await activeRunStarted.promise;
					await harness.session.abort();
					activeRunHold.resolve();
					await turn2.catch(() => undefined);

					await harness.sandbox.controlServer.waitForGateAborted(
						"f6-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.sandbox.controlServer.wasGateAborted("f6-t1-1")).toBe(
						true,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T1.2 session.abort() suppresses late callbacks from aborted background tasks",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape: true },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t1-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-t1-2"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-t1-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"active turn",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					harness.sandbox.controlServer.releaseGate("f6-t1-2");
					await Bun.sleep(150);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Escape suppresses a callback that completes before agent_end",
		async () => {
			const responseStarted = createDeferred<void>();
			const releaseResponse = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ model, callIndex, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "escape-race",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "escape-race"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							responseStarted.resolve();
							await releaseResponse.promise;
							if (signal?.aborted) {
								return assistantTextMessage(model, "Aborted", "aborted");
							}
						}
						return assistantTextMessage(model, "Done");
					},
				},
				async (harness) => {
					const { controlServer } = harness.sandbox;
					await harness.promptWithTimeout("Start task", FAST_FAIL_TIMEOUT_MS);
					await controlServer.waitForGateStarted(
						"escape-race",
						FAST_FAIL_TIMEOUT_MS,
					);
					const running = harness.promptWithTimeout(
						"Wait for response",
						FAST_FAIL_TIMEOUT_MS,
					);
					await responseStarted.promise;
					harness.session.clearQueue();
					const abort = harness.session.abort();
					try {
						controlServer.releaseGate("escape-race");
						await harness.waitForStatusWidget(
							(lines) => lines.length === 0,
							FAST_FAIL_TIMEOUT_MS,
						);
					} finally {
						releaseResponse.resolve();
						await Promise.all([running, abort]);
					}
					await harness.promptWithTimeout("New request", FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T1.3 run-subagent preserves existing Escape behavior (stops active subagent on abort)",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ callIndex, model, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-sub-1",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Abort target",
										prompt: "Stay running",
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f6-sub-gate",
						replyText: "should-abort",
					});
					await harness.promptWithTimeout(
						"start subagent",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"next turn",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					await harness.sandbox.controlServer.waitForGateAborted(
						"f6-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(
						harness.sandbox.controlServer.wasGateAborted("f6-sub-gate"),
					).toBe(true);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T1.4 session_shutdown aborts all running background tasks cleanly",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t1-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-t1-4"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-t1-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
					await harness.sandbox.controlServer.waitForGateAborted(
						"f6-t1-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.sandbox.controlServer.wasGateAborted("f6-t1-4")).toBe(
						true,
					);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T1.5 session_shutdown suppresses late callback settlement with zero runtime errors",
		async () => {
			await withSandbox(
				{
					enableConsultAdvisor: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t1-5",
									name: "consult_advisor",
									arguments: {
										question: "Late settle",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "late-answer",
						gateKey: "f6-late-adv",
					});
					await harness.promptWithTimeout("start adv", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-late-adv",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
					harness.sandbox.controlServer.releaseGate("f6-late-adv");
					await Bun.sleep(150);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F7 Compaction Deferral & isChildAgentProcess Guard", () => {
	test.each([{ finish: "during compaction" }, { finish: "after resume" }])(
		"threshold compaction preserves background work that finishes $finish",
		async ({ finish }) => {
			const compacting = createDeferred<void>();
			const releaseCompaction = createDeferred<void>();
			const resumed = createDeferred<void>();
			const releaseResponse = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					triggerReserveTokens: 44_000,
					onBeforeCompact: async () => {
						compacting.resolve();
						await releaseCompaction.promise;
						return { summary: "Short summary" };
					},
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							const response = assistantToolCallMessage(model, [
								{
									id: "threshold-task",
									name: "bash",
									arguments: {
										background: true,
										command: gateBashCommand(controlUrl, "threshold-task", {
											stdout: "threshold-output",
										}),
									},
								},
								{
									id: "threshold-agent",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Worker job",
										prompt: "Run task",
									},
								},
							]);
							return {
								...response,
								usage: {
									...response.usage,
									input: 30_000,
									totalTokens: 30_000,
								},
							};
						}
						if (callIndex === 1) {
							resumed.resolve();
							await releaseResponse.promise;
						}
						return assistantTextMessage(model, "Done");
					},
				},
				async (harness) => {
					const { controlServer } = harness.sandbox;
					controlServer.enqueueWorkerPlan({
						gateKey: "threshold-agent",
						replyText: "Worker output",
					});
					const running = harness.promptAndWait("Start background work");
					try {
						await Promise.race([
							compacting.promise,
							Bun.sleep(FAST_FAIL_TIMEOUT_MS).then(() => {
								throw new Error(
									`Threshold compaction did not start: ${harness.events.map((event) => event.type).join(", ")}`,
								);
							}),
						]);
						expect(harness.recordedSoundCalls()).toHaveLength(0);
						expect(harness.recordedCmuxCalls()).toHaveLength(0);
						expect(
							harness.ui.widgets.get("session-status-panel")?.join(" ") ?? "",
						).toContain("1 running");
						await Promise.all([
							controlServer.waitForGateStarted(
								"threshold-task",
								FAST_FAIL_TIMEOUT_MS,
							),
							controlServer.waitForGateStarted(
								"threshold-agent",
								FAST_FAIL_TIMEOUT_MS,
							),
						]);
						const finishWork = async (): Promise<void> => {
							controlServer.releaseGate("threshold-task");
							controlServer.releaseGate("threshold-agent");
							await harness.waitForStatusWidget(
								(lines) =>
									!lines.some((line) => line.includes("Background:")) &&
									lines.some(
										(line) => line.includes("Agents:") && line.includes("✓ 1"),
									),
								FAST_FAIL_TIMEOUT_MS,
							);
						};
						if (finish === "during compaction") {
							await finishWork();
							expect(
								extractBackgroundResultMessages(harness.session),
							).toHaveLength(0);
							expect(
								extractSubagentFeedbackMessages(harness.session),
							).toHaveLength(0);
						}
						releaseCompaction.resolve();
						await Promise.race([
							resumed.promise,
							Bun.sleep(FAST_FAIL_TIMEOUT_MS).then(() => {
								throw new Error("Interrupted request did not resume");
							}),
						]);
						if (finish === "after resume") {
							await finishWork();
						} else {
							expect(
								extractBackgroundResultMessages(harness.session).length +
									extractSubagentFeedbackMessages(harness.session).length,
							).toBeGreaterThan(0);
						}
					} finally {
						releaseCompaction.resolve();
						releaseResponse.resolve();
						await running;
					}
					await harness.session.waitForIdle();
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						1,
					);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
	test(
		"F7.T1.1 callback finishing during active compaction buffers until session_compact",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { summary: "Compacted ok" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t1-1"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session.compact();
					await compactionEntered.promise;

					harness.sandbox.controlServer.releaseGate("f7-t1-1");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					compactionRelease.resolve();
					await compactPromise;
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T1.2 multiple callbacks completing during compaction preserve arrival order on flush",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { summary: "Compacted multi" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-ord-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-ord-1", {
											stdout: "FIRST_DONE",
										}),
										background: true,
									},
								},
								{
									id: "f7-ord-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-ord-2", {
											stdout: "SECOND_DONE",
										}),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start two", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-ord-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-ord-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session.compact();
					await compactionEntered.promise;

					harness.sandbox.controlServer.releaseGate("f7-ord-2");
					await harness.waitForStatusWidget((lines) => {
						const text = lines.join("\n");
						return text.includes("1 running") && !text.includes("2 running");
					}, FAST_FAIL_TIMEOUT_MS);
					harness.sandbox.controlServer.releaseGate("f7-ord-1");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					compactionRelease.resolve();
					await compactPromise;
					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length === 2,
						FAST_FAIL_TIMEOUT_MS,
					);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(2);
					const firstFlushedText = `${callbacks[0]?.content ?? ""}\n${String(callbacks[0]?.details?.["summary"] ?? "")}`;
					const secondFlushedText = `${callbacks[1]?.content ?? ""}\n${String(callbacks[1]?.details?.["summary"] ?? "")}`;
					expect(firstFlushedText).toContain("SECOND_DONE");
					expect(firstFlushedText).not.toContain("FIRST_DONE");
					expect(secondFlushedText).toContain("FIRST_DONE");
					expect(secondFlushedText).not.toContain("SECOND_DONE");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each([
		{
			first: "subagent",
			customTypes: ["subagents-feedback", "background-task-result"],
		},
		{
			first: "bash",
			customTypes: ["background-task-result", "subagents-feedback"],
		},
	])(
		"compaction delivers mixed callbacks in completion order ($first first)",
		async ({ first, customTypes }) => {
			const compacting = createDeferred<void>();
			const releaseCompaction = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compacting.resolve();
						await releaseCompaction.promise;
						return { summary: "Mixed callbacks" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) =>
						callIndex === 0
							? assistantToolCallMessage(model, [
									{
										id: "mixed-agent",
										name: "subagent_start",
										arguments: {
											agentId: "TestWorker",
											taskName: "Worker job",
											prompt: "Run task",
										},
									},
									{
										id: "mixed-bash",
										name: "bash",
										arguments: {
											background: true,
											command: gateBashCommand(controlUrl, "bash"),
										},
									},
								])
							: assistantTextMessage(model, "Done"),
				},
				async (harness) => {
					const { controlServer } = harness.sandbox;
					controlServer.enqueueWorkerPlan({
						gateKey: "subagent",
						replyText: "Worker output",
					});
					await harness.promptWithTimeout(
						"Start worker and command",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Promise.all([
						controlServer.waitForGateStarted("subagent", FAST_FAIL_TIMEOUT_MS),
						controlServer.waitForGateStarted("bash", FAST_FAIL_TIMEOUT_MS),
					]);
					const compact = harness.session.compact();
					const callbackTypes = () =>
						harness.sessionManager
							.getBranch()
							.flatMap((entry) =>
								entry.type === "custom_message" &&
								customTypes.some((type) => type === entry.customType)
									? [entry.customType]
									: [],
							);
					try {
						await compacting.promise;
						for (const tool of [
							first,
							first === "bash" ? "subagent" : "bash",
						]) {
							controlServer.releaseGate(tool);
							await harness.waitForStatusWidget(
								(lines) =>
									tool === "subagent"
										? lines.some(
												(line) =>
													line.includes("Agents:") && line.includes("✓ 1"),
											)
										: !lines.some((line) => line.includes("Background:")),
								FAST_FAIL_TIMEOUT_MS,
							);
						}
						expect(callbackTypes()).toEqual([]);
					} finally {
						releaseCompaction.resolve();
						await compact;
					}
					await harness.session.waitForIdle();
					expect(callbackTypes()).toEqual([...customTypes]);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T1.3 cancelled compaction records the buffered callback without starting a turn",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { cancel: true };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t1-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t1-3"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t1-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session
						.compact()
						.catch(() => undefined);
					await compactionEntered.promise;
					harness.sandbox.controlServer.releaseGate("f7-t1-3");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					compactionRelease.resolve();
					await compactPromise;
					await harness.session.waitForIdle();
					expect(countSettled(harness)).toBe(1);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T1.4 PI_AGENT_SUITE_CHILD_AGENT_PROCESS=1 disables background: true on bash",
		async () => {
			await withSandbox(
				{
					childAgentProcess: true,
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t1-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t1-4", {
											stdout: "CHILD_SYNC_DONE",
										}),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, "child-done");
					},
				},
				async (harness) => {
					const promptPromise = harness.promptWithTimeout(
						"run child bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t1-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(120);
					expect(harness.session.isStreaming).toBe(true);
					expect(findToolEndEvents(harness, "bash")).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f7-t1-4");
					await promptPromise;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(
						extractResultText(findToolEndEvents(harness, "bash")[0]?.result),
					).toContain("CHILD_SYNC_DONE");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T1.5 PI_AGENT_SUITE_CHILD_AGENT_PROCESS=1 disables wait_seconds auto-backgrounding",
		async () => {
			await withSandbox(
				{
					childAgentProcess: true,
					backgroundToolsConfig: { waitTimeoutSeconds: 0.1 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t1-5",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t1-5", {
											stdout: "CHILD_NO_TIMEOUT_BG",
										}),
										wait_seconds: 0.1,
									},
								},
							]);
						}
						return assistantTextMessage(model, "child-done");
					},
				},
				async (harness) => {
					const promptPromise = harness.promptWithTimeout(
						"run child wait",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t1-5",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(220);
					expect(harness.session.isStreaming).toBe(true);
					expect(findToolEndEvents(harness, "bash")).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f7-t1-5");
					await promptPromise;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 1: F8 completion-sound & cmux Async Work Gating", () => {
	test(
		"F8.T1.1 intermediate agent_end while background bash is active suppresses completion-sound & cmux",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-t1-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f8-t1-1"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-t1-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(150);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-t1-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T1.2 final agent_end after background bash callback turn fires completion-sound & cmux once",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-t1-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f8-t1-2"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `final-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-t1-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(120);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-t1-2");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T1.3 intermediate agent_end while subagent_start child is active suppresses completion-sound & cmux",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-sub-1",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Subagent work",
										prompt: "Work",
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f8-sub-gate",
						replyText: "subagent-ok",
					});
					await harness.promptWithTimeout("start sub", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(150);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-sub-gate");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T1.4 final agent_end after active subagent completes fires completion-sound & cmux",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-sub-2",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Subagent notify",
										prompt: "Work",
									},
								},
							]);
						}
						return assistantTextMessage(model, `final-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f8-sub-gate-2",
						replyText: "done",
					});
					await harness.promptWithTimeout("start sub", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-sub-gate-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-sub-gate-2");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T1.5 ordinary synchronous run with zero async work fires completion-sound & cmux",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ model }) =>
						assistantTextMessage(model, "sync-complete"),
				},
				async (harness) => {
					await harness.promptWithTimeout("hello", FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F1 Boundary, Corner & Negative Cases", () => {
	test(
		"F1.T2.1 enabled: false in background-tools config keeps bash synchronous even with background: true",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { enabled: false },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t2-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t2-1", {
											stdout: "DISABLED_SYNC_OK",
										}),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, "done");
					},
				},
				async (harness) => {
					const promptPromise = harness.promptWithTimeout(
						"run",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t2-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(150);
					expect(harness.session.isStreaming).toBe(true);
					expect(findToolEndEvents(harness, "bash")).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f1-t2-1");
					await promptPromise;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(
						extractResultText(findToolEndEvents(harness, "bash")[0]?.result),
					).toContain("DISABLED_SYNC_OK");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T2.2 waitTimeoutSeconds: 0 disables auto-timeout while explicit background: true still works",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 0 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t2-2-sync",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t2-2-sync", {
											stdout: "NO_AUTO_TIMEOUT",
										}),
									},
								},
							]);
						}
						if (callIndex === 2) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t2-2-bg",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t2-2-bg"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout(
						"sync without arg",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t2-2-sync",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(180);
					expect(harness.session.isStreaming).toBe(true);
					harness.sandbox.controlServer.releaseGate("f1-t2-2-sync");
					await turn1;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					await harness.promptWithTimeout("explicit bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t2-2-bg",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					harness.sandbox.controlServer.releaseGate("f1-t2-2-bg");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T2.3 disabled tools omit background arguments and bash stays synchronous",
		async () => {
			const disabledTools = [
				"bash",
				"consult_advisor",
				"convene_council",
				"describe_image",
				"subagent_query",
				"subagent_wait",
				"fake_slow",
			];
			await withSandbox(
				{
					backgroundToolsConfig: {
						enabled: true,
						waitTimeoutSeconds: 30,
						tools: Object.fromEntries(
							disabledTools.map((name) => [name, { enabled: false }]),
						),
					},
					enableMcp: true,
					enableVision: true,
					enableConsultAdvisor: true,
					enableCouncil: true,
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t2-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t2-3"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, "done");
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["fake_slow"],
						FAST_FAIL_TIMEOUT_MS,
					);
					for (const name of disabledTools) {
						const tool = harness.session
							.getAllTools()
							.find((t) => t.name === name);
						if (!tool) {
							throw new Error(`Missing tool: ${name}`);
						}
						const { properties } = tool.parameters as {
							properties: Record<string, unknown>;
						};
						expect(properties).not.toHaveProperty("background");
						expect(properties).not.toHaveProperty("wait_seconds");
					}
					const turn1 = harness.promptWithTimeout("run", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t2-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(150);
					expect(harness.session.isStreaming).toBe(true);
					harness.sandbox.controlServer.releaseGate("f1-t2-3");
					await turn1;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T2.4 backgrounded bash preserves partial stdout emitted before timeout transition",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t2-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f1-t2-4", {
											partialStdout: "PARTIAL_OUTPUT_BEFORE_BG\n",
											stdout: "FINAL_OUTPUT_AFTER_BG",
										}),
										wait_seconds: 0.5,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("run partial", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f1-t2-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					const bashEnd = findToolEndEvents(harness, "bash")[0];
					expect(bashEnd?.isError).toBe(false);
					expect(extractResultText(bashEnd?.result)).toContain(
						"PARTIAL_OUTPUT_BEFORE_BG",
					);

					harness.sandbox.controlServer.releaseGate("f1-t2-4");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F1.T2.5 backgrounded bash command failing immediately delivers status failed rather than hanging",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f1-t2-5",
									name: "bash",
									arguments: {
										command: fastBashCommand("ERR_TRACE", 3),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `recovered-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("fail fast", FAST_FAIL_TIMEOUT_MS);
					await harness.waitForEvent(
						() =>
							harness.session.isIdle &&
							extractBackgroundResultMessages(harness.session).length === 1,
						FAST_FAIL_TIMEOUT_MS,
					);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("failed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F2 Boundary, Corner & Negative Cases", () => {
	test(
		"F2.T2.1 backgrounded package tool failures (MCP protocol / unknown subagent_query / advisor HTTP 500) deliver callbacks",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: {
						tools: { subagent_query: { enabled: true } },
					},
					enableConsultAdvisor: true,
					enableMcp: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-err-adv",
									name: "consult_advisor",
									arguments: { question: "Fail 500", background: true },
								},
								{
									id: "f2-err-mcp",
									name: "fake_protocol_error",
									arguments: { key: "mcp-err-gate", background: true },
								},
								{
									id: "f2-err-qry",
									name: "subagent_query",
									arguments: {
										sessionId: 999,
										question: "Missing session",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `handled-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor", "subagent_query", "fake_protocol_error"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						errorStatus: 500,
						gateKey: "adv-err-gate",
					});
					await harness.promptWithTimeout(
						"trigger 3 errors",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"adv-err-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"mcp-err-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("adv-err-gate");
					harness.sandbox.controlServer.releaseGate("mcp-err-gate");

					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length === 3,
						FAST_FAIL_TIMEOUT_MS,
					);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(3);
					const advCb = callbacks.find(
						(cb) => cb.details?.["toolName"] === "consult_advisor",
					);
					const mcpCb = callbacks.find(
						(cb) => cb.details?.["toolName"] === "fake_protocol_error",
					);
					const qryCb = callbacks.find(
						(cb) => cb.details?.["toolName"] === "subagent_query",
					);
					expect(advCb).toBeDefined();
					const advText = `${advCb?.content ?? ""}\n${String(advCb?.details?.["summary"] ?? "")}`;
					expect(
						advText.includes("Advisor request failed") ||
							advText.includes("500"),
					).toBe(true);
					expect(mcpCb?.details?.["status"]).toBe("failed");
					expect(qryCb?.details?.["status"]).toBe("failed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T2.2 per-tool config tools.consult_advisor.enabled: false keeps consult_advisor synchronous",
		async () => {
			await withSandbox(
				{
					enableConsultAdvisor: true,
					backgroundToolsConfig: {
						enabled: true,
						tools: { consult_advisor: { enabled: false } },
					},
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t2-2",
									name: "consult_advisor",
									arguments: { question: "Sync only" },
								},
							]);
						}
						return assistantTextMessage(model, "done");
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "sync-advisor",
						gateKey: "adv-disabled-gate",
					});
					const turn1 = harness.promptWithTimeout("ask", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"adv-disabled-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(150);
					expect(harness.session.isStreaming).toBe(true);
					harness.sandbox.controlServer.releaseGate("adv-disabled-gate");
					await turn1;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T2.3 mcp__* respects AbortSignal cancellation when aborted in background",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					enableMcp: true,
					backgroundToolsConfig: { abortOnEscape: true },
					onStreamCall: async ({ callIndex, model, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t2-3",
									name: "fake_slow",
									arguments: { key: "mcp-abort-gate", background: true },
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["fake_slow"],
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("start mcp", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"mcp-abort-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"interrupt",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					await harness.sandbox.controlServer.waitForGateAborted(
						"mcp-abort-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(
						harness.sandbox.controlServer.wasGateAborted("mcp-abort-gate"),
					).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each(["print", "rpc"] as const)(
		"F2.T2.4 subagent_wait in %s mode waits for feedback before settlement and rejects wait_seconds",
		async (uiMode) => {
			// Arrange: only RPC bash can detach; child waits must still block settlement.
			let startedSessionId = 1;
			let syncWaitIssuedResolve!: () => void;
			const syncWaitIssued = new Promise<void>((resolve) => {
				syncWaitIssuedResolve = resolve;
			});
			await withSandbox(
				{
					uiMode,
					backgroundToolsConfig: {
						waitTimeoutSeconds: 0.05,
						tools: { subagent_wait: { waitTimeoutSeconds: 0.05 } },
					},
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t2-4-s",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Survive detach",
										prompt: "Run",
									},
								},
							]);
						}
						if (callIndex === 1) {
							return assistantToolCallMessage(model, [
								{
									id: "f2-t2-4-w-reject",
									name: "subagent_wait",
									arguments: {
										sessionIds: [startedSessionId],
										timeout: 60,
										wait_seconds: 0.15,
									},
								},
							]);
						}
						if (callIndex === 2) {
							syncWaitIssuedResolve();
							return assistantToolCallMessage(model, [
								{
									id: "f2-t2-4-w-sync",
									name: "subagent_wait",
									arguments: {
										sessionIds: [startedSessionId],
										timeout: 60,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					expect(harness.session.getActiveToolNames()).toContain(
						"subagent_wait",
					);
					const allTools = harness.session.getAllTools();
					const bashInfo = allTools.find((tool) => tool.name === "bash");
					const waitInfo = allTools.find(
						(tool) => tool.name === "subagent_wait",
					);
					const bashProps = (
						bashInfo?.parameters as unknown as {
							readonly properties?: Record<string, unknown>;
						}
					)?.properties;
					const waitProps = (
						waitInfo?.parameters as unknown as {
							readonly properties?: Record<string, unknown>;
						}
					)?.properties;
					expect(bashProps?.["background"] !== undefined).toBe(
						uiMode === "rpc",
					);
					expect(bashProps?.["wait_seconds"]).toBeUndefined();
					expect(waitProps?.["background"]).toBeUndefined();
					expect(waitProps?.["wait_seconds"]).toBeUndefined();

					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "sub-detach-alive",
						replyText: "alive-after-print-sync-wait",
					});
					// Act: request a timed detach, then a synchronous wait on the same child.
					const runPromise = harness.promptWithTimeout(
						"start+wait",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sub-detach-alive",
						FAST_FAIL_TIMEOUT_MS,
					);
					const startEnd = findToolEndEvents(harness, "subagent_start")[0];
					startedSessionId = extractSessionIdFromSubagentResult(
						startEnd?.result,
					);
					await syncWaitIssued;
					// Assert: settlement stays blocked past the detach threshold until feedback arrives.
					await Bun.sleep(120);
					expect(countSettled(harness)).toBe(0);
					const rejectedWait = findToolEndEvents(harness, "subagent_wait")[0];
					expect(rejectedWait?.isError).toBe(true);
					expect(findToolEndEvents(harness, "subagent_wait")).toHaveLength(1);
					expect(
						harness.sandbox.controlServer.wasGateAborted("sub-detach-alive"),
					).toBe(false);

					harness.sandbox.controlServer.releaseGate("sub-detach-alive");
					await runPromise;
					const waitEnds = findToolEndEvents(harness, "subagent_wait");
					expect(waitEnds).toHaveLength(2);
					expect(waitEnds[1]?.isError).toBe(false);
					expect(
						(waitEnds[1]?.result as { details?: { outcome?: string } })?.details
							?.outcome,
					).toBe("feedback");
					expect(
						harness.events
							.filter(
								(event) =>
									event === waitEnds[1] || event.type === "agent_settled",
							)
							.map((event) => event.type),
					).toEqual(["tool_execution_end", "agent_settled"]);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F2.T2.5 concurrent multi-tool background launches track distinct taskIds per tool",
		async () => {
			await withSandbox(
				{
					enableConsultAdvisor: true,
					enableMcp: true,
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "multi-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "multi-bash"),
										background: true,
									},
								},
								{
									id: "multi-2",
									name: "consult_advisor",
									arguments: { question: "Multi adv", background: true },
								},
								{
									id: "multi-3",
									name: "fake_slow",
									arguments: { key: "multi-mcp", background: true },
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor", "fake_slow"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "multi-adv-ok",
						gateKey: "multi-adv",
					});
					await harness.promptWithTimeout("launch 3", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"multi-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"multi-adv",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"multi-mcp",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("multi-bash");
					harness.sandbox.controlServer.releaseGate("multi-adv");
					harness.sandbox.controlServer.releaseGate("multi-mcp");

					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length === 3,
						FAST_FAIL_TIMEOUT_MS,
					);
					const taskIds = extractBackgroundResultMessages(harness.session).map(
						(msg) => String(msg.details?.["taskId"] ?? ""),
					);
					expect(new Set(taskIds).size).toBe(3);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F3 Boundary, Corner & Negative Cases", () => {
	test(
		"F3.T2.1 Ctrl+B when idle (no active foreground tools) returns consumed: false",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ model }) => assistantTextMessage(model, "idle-ok"),
				},
				async (harness) => {
					await harness.promptWithTimeout("hello", FAST_FAIL_TIMEOUT_MS);
					expect(harness.session.isIdle).toBe(true);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(false);
					expect(harness.ui.pressTerminalKey(CTRL_B_KITTY_PRESS)).toBe(false);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T2.2 Kitty CSI-u Ctrl+B release event (\\x1b[98;5:3u) is ignored and does not background",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t2-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t2-2"),
									},
								},
							]);
						}
						return assistantTextMessage(model, "done");
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout("run", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t2-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_KITTY_RELEASE)).toBe(false);
					await Bun.sleep(100);
					expect(harness.session.isStreaming).toBe(true);

					harness.sandbox.controlServer.releaseGate("f3-t2-2");
					await turn1;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T2.3 non-Ctrl+B keys during active foreground bash return consumed: false",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t2-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t2-3"),
									},
								},
							]);
						}
						return assistantTextMessage(model, "done");
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout("run", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t2-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(NON_CTRL_B_KEY)).toBe(false);
					expect(harness.ui.pressTerminalKey(CTRL_C_KEY)).toBe(false);
					expect(harness.session.isStreaming).toBe(true);

					harness.sandbox.controlServer.releaseGate("f3-t2-3");
					await turn1;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T2.4 custom shortcut in config.json disables default Ctrl+B consumption",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: {
						waitTimeoutSeconds: 30,
						shortcut: "ctrl+g",
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t2-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t2-4"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout("run", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t2-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(false);
					expect(harness.session.isStreaming).toBe(true);

					harness.sandbox.controlServer.releaseGate("f3-t2-4");
					await turn1;
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F3.T2.5 pressing Ctrl+B a second time after tool already backgrounded returns consumed: false",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f3-t2-5",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f3-t2-5"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout("run", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f3-t2-5",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(true);
					await turn1;
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(false);
					harness.sandbox.controlServer.releaseGate("f3-t2-5");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F4 Boundary, Corner & Negative Cases", () => {
	test(
		"F4.T2.1 calling session.prompt() while streaming without streamingBehavior rejects cleanly",
		async () => {
			const streamEntered = createDeferred<void>();
			const streamHold = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t2-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t2-1"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							streamEntered.resolve();
							await streamHold.promise;
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t2-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"streaming",
						FAST_FAIL_TIMEOUT_MS,
					);
					await streamEntered.promise;
					await expect(harness.session.prompt("conflict")).rejects.toThrow();
					streamHold.resolve();
					await turn2;
					harness.sandbox.controlServer.releaseGate("f4-t2-1");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T2.2 background bash finishing almost immediately before Turn 1 settles does not deadlock Turn 2",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t2-2",
									name: "bash",
									arguments: {
										command: fastBashCommand("INSTANT_BG_OK"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `turn-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("instant bg", FAST_FAIL_TIMEOUT_MS);
					await harness.waitForEvent(
						() =>
							harness.session.isIdle &&
							extractBackgroundResultMessages(harness.session).length === 1,
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("next turn", FAST_FAIL_TIMEOUT_MS);
					expect(harness.session.isIdle).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T2.3 concurrent user prompt neither cancels nor corrupts unrelated running background task",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t2-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t2-3"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t2-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout(
						"unrelated question",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.sandbox.controlServer.wasGateAborted("f4-t2-3")).toBe(
						false,
					);
					harness.sandbox.controlServer.releaseGate("f4-t2-3");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T2.4 session messages preserve valid role ordering across interleaved turns and callbacks",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t2-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t2-4"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t2-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("interleaved", FAST_FAIL_TIMEOUT_MS);
					harness.sandbox.controlServer.releaseGate("f4-t2-4");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);

					const roles = harness.session.messages
						.map((msg) => msg.role)
						.filter((role) => role !== "system");
					expect(roles[0]).toBe("user");
					expect(roles).toContain("toolResult");
					expect(roles).toContain("custom");
					expect(roles[roles.length - 1]).toBe("assistant");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F4.T2.5 long-held background task remains healthy across multiple user turns before releasing",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f4-t2-5",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f4-t2-5"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f4-t2-5",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("msg 1", FAST_FAIL_TIMEOUT_MS);
					await harness.promptWithTimeout("msg 2", FAST_FAIL_TIMEOUT_MS);
					expect(harness.sandbox.controlServer.wasGateAborted("f4-t2-5")).toBe(
						false,
					);
					harness.sandbox.controlServer.releaseGate("f4-t2-5");
					await harness.waitForSettledCount(4, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F5 Boundary, Corner & Negative Cases", () => {
	test(
		"F5.T2.1 background-task-result details include taskId, toolName, label, status, and durationMs",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t2-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t2-1"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-t2-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("f5-t2-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					const details = extractBackgroundResultMessages(harness.session)[0]
						?.details;
					expect(typeof details?.["taskId"]).toBe("string");
					expect(String(details?.["taskId"] ?? "").length).toBeGreaterThan(0);
					expect(details?.["toolName"]).toBe("bash");
					expect(typeof details?.["label"]).toBe("string");
					expect(details?.["status"]).toBe("completed");
					expect(typeof details?.["durationMs"]).toBe("number");
					expect(Number(details?.["durationMs"] ?? -1)).toBeGreaterThanOrEqual(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each([false, true])(
		"F5.T2.2 nextTurn checks the branch at the next prompt: navigate=%s",
		async (navigateAway) => {
			const foregroundTurn = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { deliverAs: "nextTurn" },
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t2-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t2-2"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 1) {
							await foregroundTurn.promise;
						}
						return assistantTextMessage(model, `turn-${callIndex}`);
					},
				},
				async (harness) => {
					const running = harness.promptWithTimeout(
						"start",
						FAST_FAIL_TIMEOUT_MS,
					);
					try {
						await harness.sandbox.controlServer.waitForGateStarted(
							"f5-t2-2",
							FAST_FAIL_TIMEOUT_MS,
						);
						harness.sandbox.controlServer.releaseGate("f5-t2-2");
						await harness.waitForStatusWidget(
							(lines) => lines.length === 0,
							FAST_FAIL_TIMEOUT_MS,
						);
					} finally {
						foregroundTurn.resolve();
						await running;
					}
					expect(countSettled(harness)).toBe(1);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(harness.recordedSoundCalls()).toHaveLength(0);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					if (navigateAway) {
						const user = harness.sessionManager
							.getBranch()
							.find((e) => e.type === "message" && e.message.role === "user");
						if (!user) {
							throw new Error("missing user entry");
						}
						await harness.session.navigateTree(user.id);
					}
					await harness.promptWithTimeout(
						"next user turn",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(2);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						navigateAway ? 0 : 1,
					);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F5.T2.3 backgrounded tool throwing an exception delivers status failed with error details",
		async () => {
			await withSandbox(
				{
					enableMcp: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t2-3",
									name: "fake_protocol_error",
									arguments: {
										key: "f5-err-gate",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `recovered-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["fake_protocol_error"],
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("bad mcp", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-err-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("f5-err-gate");
					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length === 1,
						FAST_FAIL_TIMEOUT_MS,
					);
					const details = extractBackgroundResultMessages(harness.session)[0]
						?.details;
					expect(details?.["status"]).toBe("failed");
					expect(
						typeof details?.["error"] === "string" ||
							typeof details?.["summary"] === "string",
					).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F5.T2.4 callback arriving right as streaming turn ends is never dropped or double-delivered",
		async () => {
			const turn2Entered = createDeferred<void>();
			const turn2Release = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t2-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t2-4"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Entered.resolve();
							await turn2Release.promise;
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-t2-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"stream",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Entered.promise;
					harness.sandbox.controlServer.releaseGate("f5-t2-4");
					turn2Release.resolve();
					await turn2;
					await harness.waitForEvent(
						() =>
							harness.session.isIdle &&
							extractBackgroundResultMessages(harness.session).length >= 1,
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(100);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F5.T2.5 background task emits at most one background-task-result callback per taskId",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f5-t2-5",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f5-t2-5"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f5-t2-5",
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.releaseGate("f5-t2-5");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await Bun.sleep(120);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F6 Boundary, Corner & Negative Cases", () => {
	test(
		"F6.T2.1 abortOnEscape: false keeps background bash running across session.abort()",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape: false },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t2-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-t2-1"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `resumed-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-t2-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout("next", FAST_FAIL_TIMEOUT_MS);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					await Bun.sleep(100);
					expect(harness.sandbox.controlServer.wasGateAborted("f6-t2-1")).toBe(
						false,
					);

					harness.sandbox.controlServer.releaseGate("f6-t2-1");
					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length === 1,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(
						extractBackgroundResultMessages(harness.session)[0]?.details?.[
							"status"
						],
					).toBe("completed");
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each([
		{ abortOnEscape: false, switchSession: false },
		{ abortOnEscape: false, switchSession: true },
		{ abortOnEscape: true, switchSession: false },
	])(
		"F6.T2.1b finished background bash queued during streaming across Escape abort (abortOnEscape=$abortOnEscape, switchSession=$switchSession)",
		async ({ abortOnEscape, switchSession }) => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t2-1b",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-t2-1b"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start bg", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-t2-1b",
						FAST_FAIL_TIMEOUT_MS,
					);

					const turn2 = harness.promptWithTimeout(
						"turn 2",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Started.promise;

					harness.sandbox.controlServer.releaseGate("f6-t2-1b");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.agent.hasQueuedMessages()).toBe(true);

					// Interactive Escape clears Pi's queue before aborting the active run.
					harness.session.clearQueue();
					await harness.session.abort();
					await turn2.catch(() => undefined);

					expect(harness.session.isIdle).toBe(true);
					expect(countSettled(harness)).toBe(2);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					if (switchSession) {
						await harness.session.extensionRunner.emit({
							type: "session_shutdown",
							reason: "new",
						});
						await harness.session.extensionRunner.emit({
							type: "session_start",
							reason: "new",
						});
					}

					await harness.promptWithTimeout("next prompt", FAST_FAIL_TIMEOUT_MS);
					const expectedCount = !abortOnEscape && !switchSession ? 1 : 0;
					const results = extractBackgroundResultMessages(harness.session);
					expect(results).toHaveLength(expectedCount);
					if (expectedCount === 1) {
						expect(results[0]?.content).toContain("gate-finished");
						expect(
							harness.events.filter(
								(event) =>
									event.type === "tool_execution_start" &&
									event.toolName === "bash",
							),
						).toHaveLength(1);
						await harness.promptWithTimeout(
							"another prompt",
							FAST_FAIL_TIMEOUT_MS,
						);
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(1);
					}
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T2.2 session.abort() when zero background tasks exist leaves session clean",
		async () => {
			const turn1Started = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ callIndex, model, signal }) => {
						if (callIndex === 0) {
							turn1Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, "ok");
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout(
						"abort me",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn1Started.promise;
					await harness.session.abort();
					await turn1.catch(() => undefined);
					expect(harness.session.isIdle).toBe(true);
					expect(harness.extensionErrors).toHaveLength(0);
					await harness.promptWithTimeout("recover", FAST_FAIL_TIMEOUT_MS);
					expect(harness.session.isIdle).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T2.3 session_shutdown while both background bash and active subagent run aborts both with zero errors",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-both-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-both-bash"),
										background: true,
									},
								},
								{
									id: "f6-both-sub",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Concurrent worker",
										prompt: "Work",
									},
								},
							]);
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f6-both-sub-gate",
						replyText: "never",
					});
					await harness.promptWithTimeout("start both", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-both-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-both-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
					await Promise.all([
						harness.sandbox.controlServer.waitForGateAborted(
							"f6-both-bash",
							FAST_FAIL_TIMEOUT_MS,
						),
						harness.sandbox.controlServer.waitForGateAborted(
							"f6-both-sub-gate",
							FAST_FAIL_TIMEOUT_MS,
						),
					]);
					expect(
						harness.sandbox.controlServer.wasGateAborted("f6-both-bash"),
					).toBe(true);
					expect(
						harness.sandbox.controlServer.wasGateAborted("f6-both-sub-gate"),
					).toBe(true);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T2.4 aborted background run does not trigger completion-sound or cmux",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape: true },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t2-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f6-t2-4"),
										background: true,
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-t2-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					const turn2 = harness.promptWithTimeout(
						"interrupt",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					await Bun.sleep(150);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F6.T2.5 late settlement after session_shutdown produces zero extensionErrors on invalidated runtime",
		async () => {
			await withSandbox(
				{
					enableMcp: true,
					onStreamCall: ({ callIndex, model }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f6-t2-5",
									name: "fake_slow",
									arguments: { key: "f6-late-mcp", background: true },
								},
							]);
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["fake_slow"],
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.promptWithTimeout("start mcp", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f6-late-mcp",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
					harness.sandbox.controlServer.releaseGate("f6-late-mcp");
					await Bun.sleep(150);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(harness.streamCalls()).toBe(2);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F7 Boundary, Corner & Negative Cases", () => {
	test(
		"F7.T2.1 background task starting before compaction and finishing after compaction delivers normally",
		async () => {
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => ({ summary: "Compacted before done" }),
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t2-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t2-1"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t2-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.session.compact();
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					harness.sandbox.controlServer.releaseGate("f7-t2-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T2.2 session_shutdown during active compaction discards buffered callbacks without stale errors",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { cancel: true };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t2-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t2-2"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t2-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session
						.compact()
						.catch(() => undefined);
					await compactionEntered.promise;
					harness.sandbox.controlServer.releaseGate("f7-t2-2");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
					compactionRelease.resolve();
					await compactPromise;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test.each([{ mode: "pending" }, { mode: "buffered" }])(
		"F7.T2.3 aborting active compaction with a $mode task does not wake the session",
		async ({ mode }) => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					backgroundToolsConfig: { abortOnEscape: true },
					onBeforeCompact: async ({ event }) => {
						compactionEntered.resolve();
						await new Promise<void>((resolve) => {
							event.signal.addEventListener("abort", () => resolve(), {
								once: true,
							});
							compactionRelease.promise.then(resolve);
						});
						return { summary: "unreachable" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t2-3",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t2-3"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t2-3",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session
						.compact()
						.catch(() => undefined);
					await compactionEntered.promise;
					if (mode === "buffered") {
						harness.sandbox.controlServer.releaseGate("f7-t2-3");
						await harness.waitForStatusWidget(
							(lines) => lines.length === 0,
							FAST_FAIL_TIMEOUT_MS,
						);
					}
					await harness.session.abort();
					compactionRelease.resolve();
					await compactPromise;
					const compactionEndEvent = await harness.waitForEvent(
						(event) => event.type === "compaction_end",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(
						compactionEndEvent.type === "compaction_end" &&
							compactionEndEvent.aborted,
					).toBe(true);
					expect(harness.sandbox.controlServer.wasGateAborted("f7-t2-3")).toBe(
						false,
					);
					await harness.session.waitForIdle();
					expect(harness.streamCalls()).toBe(2);
					if (mode === "pending") {
						expect(
							extractBackgroundResultMessages(harness.session),
						).toHaveLength(0);
						harness.sandbox.controlServer.releaseGate("f7-t2-3");
						await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					}
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(callbacks).toHaveLength(1);
					expect(callbacks[0]?.details?.["toolName"]).toBe("bash");
					expect(callbacks[0]?.details?.["status"]).toBe("completed");
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T2.4 child process mode (PI_AGENT_SUITE_CHILD_AGENT_PROCESS=1) ignores Ctrl+B keypress",
		async () => {
			await withSandbox(
				{
					childAgentProcess: true,
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t2-4",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t2-4"),
									},
								},
							]);
						}
						return assistantTextMessage(model, "done");
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout("run", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t2-4",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(false);
					expect(harness.session.isStreaming).toBe(true);
					harness.sandbox.controlServer.releaseGate("f7-t2-4");
					await turn1;
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F7.T2.5 compaction deferral appends CompactionEntry before deferred background-task-result",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { summary: "Ordered compaction" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f7-t2-5",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f7-t2-5"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `after-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f7-t2-5",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session.compact();
					await compactionEntered.promise;
					harness.sandbox.controlServer.releaseGate("f7-t2-5");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					compactionRelease.resolve();
					await compactPromise;
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);

					const compactionIndex = findLastBranchIndex(
						harness,
						(entry) => entry.type === "compaction",
					);
					const callbackIndex = findLastBranchIndex(
						harness,
						(entry) =>
							entry.type === "custom_message" &&
							entry.customType === "background-task-result",
					);
					expect(compactionIndex).toBeGreaterThanOrEqual(0);
					expect(callbackIndex).toBeGreaterThan(compactionIndex);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 2: F8 Boundary, Corner & Negative Cases", () => {
	test(
		"F8.T2.1 two concurrent background tasks keep notifications gated until the second finishes",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-two-1",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f8-two-1"),
										background: true,
									},
								},
								{
									id: "f8-two-2",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f8-two-2"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `turn-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("launch 2", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-two-1",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-two-2",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-two-1");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await Bun.sleep(120);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-two-2");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T2.2 aborted final run does not fire completion-sound or cmux",
		async () => {
			const started = createDeferred<void>();
			await withSandbox(
				{
					onStreamCall: async ({ model, signal }) => {
						started.resolve();
						await new Promise<void>((resolve) => {
							signal?.addEventListener("abort", () => resolve(), {
								once: true,
							});
						});
						return assistantTextMessage(model, "aborted", "aborted");
					},
				},
				async (harness) => {
					const turn = harness.promptWithTimeout("abort", FAST_FAIL_TIMEOUT_MS);
					await started.promise;
					await harness.session.abort();
					await turn.catch(() => undefined);
					await Bun.sleep(150);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T2.3 child agent process never fires completion-sound or cmux",
		async () => {
			await withSandbox(
				{
					childAgentProcess: true,
					onStreamCall: ({ model }) =>
						assistantTextMessage(model, "child-finished"),
				},
				async (harness) => {
					await harness.promptWithTimeout("child turn", FAST_FAIL_TIMEOUT_MS);
					await Bun.sleep(150);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T2.4 mix of 1 active subagent + 1 background bash suppresses notifications until both finish",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-mix-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f8-mix-bash"),
										background: true,
									},
								},
								{
									id: "f8-mix-sub",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Mixed worker",
										prompt: "Work",
									},
								},
							]);
						}
						return assistantTextMessage(model, `turn-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "f8-mix-sub-gate",
						replyText: "sub-done",
					});
					await harness.promptWithTimeout("launch mix", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-mix-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-mix-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);

					harness.sandbox.controlServer.releaseGate("f8-mix-bash");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await Bun.sleep(120);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-mix-sub-gate");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"F8.T2.5 disabled completion-sound with enabled cmux still gates cmux cleanly without errors",
		async () => {
			await withSandbox(
				{
					completionSoundEnabled: false,
					cmuxEnabled: true,
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "f8-t2-5",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "f8-t2-5"),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout("start", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"f8-t2-5",
						FAST_FAIL_TIMEOUT_MS,
					);
					await Bun.sleep(100);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("f8-t2-5");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(0);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 3: Cross-Feature Pairwise Combinations", () => {
	test(
		"Tier3.1 concurrent bash + consult_advisor + failing mcp__* + user prompt + streaming followUp + gating",
		async () => {
			const turn2Entered = createDeferred<void>();
			const turn2Hold = createDeferred<void>();
			await withSandbox(
				{
					enableConsultAdvisor: true,
					enableMcp: true,
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "t3-1-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "t3-1-bash"),
										background: true,
									},
								},
								{
									id: "t3-1-adv",
									name: "consult_advisor",
									arguments: { question: "Check pairwise", background: true },
								},
								{
									id: "t3-1-mcp",
									name: "fake_protocol_error",
									arguments: { key: "t3-1-mcp", background: true },
								},
							]);
						}
						if (callIndex === 2) {
							turn2Entered.resolve();
							await turn2Hold.promise;
							return assistantTextMessage(model, "turn2-user-reply");
						}
						return assistantTextMessage(model, `synth-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor", "fake_protocol_error"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "adv-ok",
						gateKey: "t3-1-adv",
					});
					await harness.promptWithTimeout("launch 3", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-1-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-1-adv",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-1-mcp",
						FAST_FAIL_TIMEOUT_MS,
					);

					const turn2 = harness.promptWithTimeout(
						"user ask",
						FAST_FAIL_TIMEOUT_MS,
					);
					await turn2Entered.promise;
					harness.sandbox.controlServer.releaseGate("t3-1-mcp");
					harness.sandbox.controlServer.releaseGate("t3-1-adv");
					await Bun.sleep(100);
					turn2Hold.resolve();
					await turn2;
					await harness.waitForEvent(
						() => extractBackgroundResultMessages(harness.session).length >= 2,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("t3-1-bash");
					await harness.waitForEvent(
						() =>
							harness.session.isIdle &&
							extractBackgroundResultMessages(harness.session).length === 3,
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					const results = extractBackgroundResultMessages(harness.session);
					expect(
						results.some(
							(m) =>
								m.details?.["toolName"] === "fake_protocol_error" &&
								m.details?.["status"] === "failed",
						),
					).toBe(true);
					expect(
						results.some(
							(m) =>
								m.details?.["toolName"] === "bash" &&
								m.details?.["status"] === "completed",
						),
					).toBe(true);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier3.2 Ctrl+B Kitty press manual backgrounding + compaction buffering + subsequent user prompt",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { summary: "Compacted after Ctrl+B" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "t3-2-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "t3-2-bash"),
									},
								},
							]);
						}
						return assistantTextMessage(model, `reply-${callIndex}`);
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout(
						"foreground",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-2-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_KITTY_PRESS)).toBe(true);
					await turn1;

					const compactPromise = harness.session.compact();
					await compactionEntered.promise;
					harness.sandbox.controlServer.releaseGate("t3-2-bash");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					compactionRelease.resolve();
					await compactPromise;
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await harness.promptWithTimeout(
						"post-compaction",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
					expect(harness.session.isIdle).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier3.3 bash + subagent_start with abortOnEscape: false: subagent stops on abort while bash survives until shutdown",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape: false },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "t3-3-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "t3-3-bash"),
										background: true,
									},
								},
								{
									id: "t3-3-sub",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Escape test",
										prompt: "Work",
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "t3-3-sub-gate",
						replyText: "stopped",
					});
					await harness.promptWithTimeout("start both", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-3-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-3-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);

					const turn2 = harness.promptWithTimeout("next", FAST_FAIL_TIMEOUT_MS);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					await harness.sandbox.controlServer.waitForGateAborted(
						"t3-3-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);

					expect(
						harness.sandbox.controlServer.wasGateAborted("t3-3-sub-gate"),
					).toBe(true);
					expect(
						harness.sandbox.controlServer.wasGateAborted("t3-3-bash"),
					).toBe(false);

					await harness.session.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
					await harness.sandbox.controlServer.waitForGateAborted(
						"t3-3-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(
						harness.sandbox.controlServer.wasGateAborted("t3-3-bash"),
					).toBe(true);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier3.4 describe_image + convene_council staggered background completions gate notifications",
		async () => {
			await withSandbox(
				{
					enableVision: true,
					enableCouncil: true,
					onStreamCall: ({ callIndex, model, imagePath }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "t3-4-vis",
									name: "describe_image",
									arguments: {
										image_path: imagePath,
										prompt: "Inspect",
										background: true,
									},
								},
								{
									id: "t3-4-council",
									name: "convene_council",
									arguments: {
										question: "Advise",
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["describe_image", "convene_council"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "vision-done",
						gateKey: "t3-4-vis",
					});
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "t3-4-council",
						councilConsensus: true,
					});
					for (let i = 0; i < 6; i += 1) {
						harness.sandbox.controlServer.enqueueWorkerPlan({
							councilConsensus: true,
						});
					}
					await harness.promptWithTimeout("run both", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-4-vis",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t3-4-council",
						FAST_FAIL_TIMEOUT_MS,
					);

					harness.sandbox.controlServer.releaseGate("t3-4-vis");
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await Bun.sleep(120);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("t3-4-council");
					await harness.waitForSettledCount(3, 6_000);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});

describe("Tier 4: Real-World Multi-Turn Orchestrator Scenarios", () => {
	test(
		"Tier4.1 Scenario 1: background bash build + subagent_start, intermediate user turn, auto-resume callbacks, gated final notify",
		async () => {
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "sc1-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "sc1-bash", {
											stdout: "BUILD_GREEN",
										}),
										background: true,
									},
								},
								{
									id: "sc1-sub",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Code audit",
										prompt: "Audit changes",
									},
								},
							]);
						}
						return assistantTextMessage(
							model,
							`orchestrator-step-${callIndex}`,
						);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "sc1-sub",
						replyText: "AUDIT_OK",
					});
					await harness.promptWithTimeout(
						"start build and audit",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc1-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc1-sub",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.session.isIdle).toBe(true);
					await Bun.sleep(100);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					await harness.promptWithTimeout(
						"status check?",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(2);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("sc1-bash");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					await Bun.sleep(100);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);

					harness.sandbox.controlServer.releaseGate("sc1-sub");
					await harness.waitForSettledCount(4, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						1,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
					expect(harness.recordedSoundCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier4.2 Scenario 2: interactive Ctrl+B backgrounding of slow bash, concurrent user instruction, callback synthesis",
		async () => {
			await withSandbox(
				{
					backgroundToolsConfig: { waitTimeoutSeconds: 30 },
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "sc2-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "sc2-bash", {
											partialStdout: "compiling...\n",
											stdout: "compiled!",
										}),
									},
								},
							]);
						}
						return assistantTextMessage(model, `step-${callIndex}`);
					},
				},
				async (harness) => {
					const turn1 = harness.promptWithTimeout(
						"compile",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc2-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(harness.ui.pressTerminalKey(CTRL_B_LEGACY)).toBe(true);
					await turn1;

					await harness.promptWithTimeout(
						"prepare release notes meanwhile",
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(countSettled(harness)).toBe(2);

					harness.sandbox.controlServer.releaseGate("sc2-bash");
					await harness.waitForSettledCount(3, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier4.3 Scenario 3: multi-tool investigation (consult_advisor + bash + mcp) with partial failure during streaming",
		async () => {
			const turn2Entered = createDeferred<void>();
			const turn2Hold = createDeferred<void>();
			await withSandbox(
				{
					enableConsultAdvisor: true,
					enableMcp: true,
					onStreamCall: async ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "sc3-adv",
									name: "consult_advisor",
									arguments: { question: "Investigate", background: true },
								},
								{
									id: "sc3-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "sc3-bash", {
											stdout: "LOGS_OK",
										}),
										background: true,
									},
								},
								{
									id: "sc3-mcp",
									name: "fake_protocol_error",
									arguments: { key: "sc3-mcp", background: true },
								},
							]);
						}
						if (callIndex === 2) {
							turn2Entered.resolve();
							await turn2Hold.promise;
							return assistantTextMessage(model, "answered-user");
						}
						return assistantTextMessage(model, `synthesized-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["consult_advisor", "fake_protocol_error"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueAuxLlm({
						text: "advisor-findings",
						gateKey: "sc3-adv",
					});
					await harness.promptWithTimeout("investigate", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc3-adv",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc3-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc3-mcp",
						FAST_FAIL_TIMEOUT_MS,
					);

					const turn2 = harness.promptWithTimeout("note", FAST_FAIL_TIMEOUT_MS);
					await turn2Entered.promise;
					harness.sandbox.controlServer.releaseGate("sc3-mcp");
					harness.sandbox.controlServer.releaseGate("sc3-adv");
					harness.sandbox.controlServer.releaseGate("sc3-bash");
					await Bun.sleep(100);
					turn2Hold.resolve();
					await turn2;

					await harness.waitForEvent(
						() =>
							harness.session.isIdle &&
							extractBackgroundResultMessages(harness.session).length === 3,
						FAST_FAIL_TIMEOUT_MS,
					);
					const callbacks = extractBackgroundResultMessages(harness.session);
					expect(
						callbacks.filter((cb) => cb.details?.["status"] === "completed"),
					).toHaveLength(2);
					expect(
						callbacks.filter((cb) => cb.details?.["status"] === "failed"),
					).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier4.4 Scenario 4: background job completes during active compaction and resumes cleanly post-compaction",
		async () => {
			const compactionEntered = createDeferred<void>();
			const compactionRelease = createDeferred<void>();
			await withSandbox(
				{
					seedCompactionHistory: true,
					onBeforeCompact: async () => {
						compactionEntered.resolve();
						await compactionRelease.promise;
						return { summary: "Session compacted" };
					},
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "sc4-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "sc4-bash", {
											stdout: "JOB_DONE",
										}),
										background: true,
									},
								},
							]);
						}
						return assistantTextMessage(model, `post-compact-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.promptWithTimeout(
						"start long job",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc4-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					const compactPromise = harness.session.compact();
					await compactionEntered.promise;
					harness.sandbox.controlServer.releaseGate("sc4-bash");
					await harness.waitForStatusWidget(
						(lines) => lines.length === 0,
						FAST_FAIL_TIMEOUT_MS,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);

					compactionRelease.resolve();
					await compactPromise;
					await harness.waitForSettledCount(2, FAST_FAIL_TIMEOUT_MS);
					await harness.waitForSoundCalls(1, FAST_FAIL_TIMEOUT_MS);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						1,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(1);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier4.5 Scenario 5: Escape abort stops background bash and run-subagent, followed by clean session_shutdown",
		async () => {
			const turn2Started = createDeferred<void>();
			await withSandbox(
				{
					backgroundToolsConfig: { abortOnEscape: true },
					onStreamCall: async ({ callIndex, model, controlUrl, signal }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "sc5-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "sc5-bash"),
										background: true,
									},
								},
								{
									id: "sc5-sub",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Abort scenario",
										prompt: "Run",
									},
								},
							]);
						}
						if (callIndex === 2) {
							turn2Started.resolve();
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), {
									once: true,
								});
							});
							return assistantTextMessage(model, "aborted", "aborted");
						}
						return assistantTextMessage(model, `ok-${callIndex}`);
					},
				},
				async (harness) => {
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "sc5-sub",
						replyText: "never",
					});
					await harness.promptWithTimeout("launch both", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc5-bash",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"sc5-sub",
						FAST_FAIL_TIMEOUT_MS,
					);

					const turn2 = harness.promptWithTimeout("next", FAST_FAIL_TIMEOUT_MS);
					await turn2Started.promise;
					await harness.session.abort();
					await turn2.catch(() => undefined);
					await Promise.all([
						harness.sandbox.controlServer.waitForGateAborted(
							"sc5-bash",
							FAST_FAIL_TIMEOUT_MS,
						),
						harness.sandbox.controlServer.waitForGateAborted(
							"sc5-sub",
							FAST_FAIL_TIMEOUT_MS,
						),
					]);

					expect(harness.sandbox.controlServer.wasGateAborted("sc5-bash")).toBe(
						true,
					);
					expect(harness.sandbox.controlServer.wasGateAborted("sc5-sub")).toBe(
						true,
					);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						0,
					);
					expect(harness.recordedCmuxCalls()).toHaveLength(0);
					expect(harness.recordedSoundCalls()).toHaveLength(0);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"Tier4.6 background_tasks tool lists and stops individual running bash task and active subagent without late callbacks",
		async () => {
			let startedSessionId = 1;
			await withSandbox(
				{
					onStreamCall: ({ callIndex, model, controlUrl }) => {
						if (callIndex === 0) {
							return assistantToolCallMessage(model, [
								{
									id: "t21-bash",
									name: "bash",
									arguments: {
										command: gateBashCommand(controlUrl, "t21-bash-gate"),
										background: true,
									},
								},
								{
									id: "t21-sub",
									name: "subagent_start",
									arguments: {
										agentId: "TestWorker",
										taskName: "Target subagent",
										prompt: "Work until stopped",
									},
								},
							]);
						}
						if (callIndex === 1) {
							return assistantTextMessage(model, "turn1-launched-both");
						}
						if (callIndex === 2) {
							return assistantToolCallMessage(model, [
								{
									id: "t21-list",
									name: "background_tasks",
									arguments: { action: "list" },
								},
							]);
						}
						if (callIndex === 3) {
							return assistantToolCallMessage(model, [
								{
									id: "t21-stop-bash",
									name: "background_tasks",
									arguments: { action: "stop", task_id: "bg-1" },
								},
							]);
						}
						if (callIndex === 4) {
							return assistantToolCallMessage(model, [
								{
									id: "t21-stop-sub",
									name: "background_tasks",
									arguments: { action: "stop", session_id: startedSessionId },
								},
							]);
						}
						return assistantTextMessage(model, `turn2-done-${callIndex}`);
					},
				},
				async (harness) => {
					await harness.waitForActiveToolNames(
						["bash", "subagent_start", "background_tasks"],
						FAST_FAIL_TIMEOUT_MS,
					);
					harness.sandbox.controlServer.enqueueWorkerPlan({
						gateKey: "t21-sub-gate",
						replyText: "never",
					});
					await harness.promptWithTimeout("launch", FAST_FAIL_TIMEOUT_MS);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t21-bash-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					await harness.sandbox.controlServer.waitForGateStarted(
						"t21-sub-gate",
						FAST_FAIL_TIMEOUT_MS,
					);
					const startEnd = findToolEndEvents(harness, "subagent_start")[0];
					startedSessionId = extractSessionIdFromSubagentResult(
						startEnd?.result,
					);

					await harness.promptWithTimeout("stop both", FAST_FAIL_TIMEOUT_MS);
					await Promise.all([
						harness.sandbox.controlServer.waitForGateAborted(
							"t21-bash-gate",
							FAST_FAIL_TIMEOUT_MS,
						),
						harness.sandbox.controlServer.waitForGateAborted(
							"t21-sub-gate",
							FAST_FAIL_TIMEOUT_MS,
						),
					]);

					const listEnd = findToolEndEvents(harness, "background_tasks")[0];
					const listText = JSON.stringify(listEnd?.result ?? {});
					expect(listText).toContain("bg-1");
					expect(listText).toContain(`#${startedSessionId}`);
					expect(
						harness.sandbox.controlServer.wasGateAborted("t21-bash-gate"),
					).toBe(true);
					expect(
						harness.sandbox.controlServer.wasGateAborted("t21-sub-gate"),
					).toBe(true);
					expect(extractBackgroundResultMessages(harness.session)).toHaveLength(
						0,
					);
					expect(extractSubagentFeedbackMessages(harness.session)).toHaveLength(
						0,
					);
					expect(harness.extensionErrors).toHaveLength(0);
				},
			);
		},
		E2E_TIMEOUT_MS,
	);
});
