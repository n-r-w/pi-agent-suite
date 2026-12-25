import { expect, test } from "bun:test";
import type { ToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_TASK_RESULT_CUSTOM_TYPE } from "../../pi-package/shared/background-tasks/contracts";
import { alive, startProbe } from "../support/rpc-background-bash-process";

/** A gate that cannot hang the old synchronous tool, even if the test stops driving it. */
function check(id: "slow" | "failed" | "last", exitCode = 0): ToolCall {
	return {
		type: "toolCall",
		id,
		name: "bash",
		arguments: {
			background: true,
			command: `printf '%s\\n' "$$" > ${id}.pid; while [[ ! -e ${id}.release ]]; do if (( SECONDS >= 5 )); then : > ${id}.expired; exit 99; fi; sleep 0.02; done; printf '%s\\n' 'rpc-bg-result-${id}'; exit ${exitCode}`,
		},
	};
}

/** Checks one model-visible outcome per handle, independently of callback wording or order. */
function expectOutcomes(
	outcomes: string[] | undefined,
	expected: [string, string][],
) {
	expect(outcomes).toHaveLength(expected.length);
	for (const [id, handle] of expected) {
		const matches = outcomes?.filter((text) =>
			text.split("\n").includes(`rpc-bg-result-${id}`),
		);
		expect(matches).toHaveLength(1);
		expect(matches?.[0]).toContain(handle);
	}
}

for (const [mode, child] of [
	["root", false],
	["marked child", true],
] as const) {
	test(`${mode} RPC overlaps bash and consumes each outcome before final settlement`, async () => {
		// SCN.01–02: finish the second check first, then launch another from result processing.
		// Arrange
		const probe = startProbe(child, [
			[check("slow"), check("failed", 7)],
			[],
			[check("last")],
			[],
			[],
		]);
		try {
			// Act: both gates remain closed until the model has made a provisional reply.
			await probe.request({ type: "prompt", message: "Run the fixture" });
			const slow = await probe.handle("slow");
			const failed = await probe.handle("failed");
			const [slowPid, failedPid] = await Promise.all([
				probe.waitForStart("slow"),
				probe.waitForStart("failed"),
			]);
			await probe.waitForEnd(2);
			expect(slowPid !== null && alive(slowPid)).toBe(true);
			if (failedPid === null || !alive(failedPid)) {
				throw new Error(
					"Second shell did not remain gated through the provisional reply",
				);
			}
			probe.release("failed");
			await probe.waitForExit(failedPid);
			expect(await probe.pending()).toBe(true);
			expect(probe.settlements()).toEqual([]);
			probe.release("slow");
			const last = await probe.handle("last");
			await probe.waitForEnd(4);
			expect(await probe.pending()).toBe(true);
			probe.release("last");
			await probe.waitForSettlement(1);

			// Assert: command data was in the two continuation requests, not a new run after settlement.
			await Bun.sleep(100);
			expect(await probe.pending()).toBe(false);
			expect(probe.settlements().map(({ aborted }) => aborted)).toEqual([
				false,
			]);
			const outcomes = probe.outcomes();
			expect(outcomes).toHaveLength(5);
			expect(outcomes.slice(0, 2)).toEqual([[], []]);
			expect(new Set([slow, failed, last]).size).toBe(3);
			const first: [string, string][] = [
				["slow", slow],
				["failed", failed],
			];
			expectOutcomes(outcomes[2], first);
			expectOutcomes(outcomes[4], [...first, ["last", last]]);

			const history = await probe.request({ type: "get_messages" });
			if (history.command !== "get_messages") {
				throw new Error("Expected RPC message history");
			}
			const results = history.data.messages.filter(
				(message) =>
					message.role === "custom" &&
					message.customType === BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
			);
			expect(results).toHaveLength(3);
			for (const [taskId, status] of [
				[slow, "completed"],
				[failed, "failed"],
				[last, "completed"],
			] as const) {
				expect(results).toContainEqual(
					expect.objectContaining({
						details: expect.objectContaining({ taskId, status }),
					}),
				);
			}
		} finally {
			await probe.close();
		}
	}, 25_000);

	test(`${mode} RPC aborts while waiting for an outstanding bash command`, async () => {
		// SCN.03: an abort during the wait kills the outstanding shell and drops a completed outcome.
		// Arrange
		const probe = startProbe(child, [
			[check("slow"), check("failed", 7)],
			[],
			[],
		]);
		try {
			await probe.request({ type: "prompt", message: "Run the fixture" });
			const [slowPid, failedPid] = await Promise.all([
				probe.waitForStart("slow"),
				probe.waitForStart("failed"),
			]);
			await probe.waitForEnd(2);
			const secondShellWasGated = failedPid !== null && alive(failedPid);
			probe.release("failed");
			if (failedPid !== null) {
				await probe.waitForExit(failedPid);
			}
			const waitingForLiveShell =
				(await probe.pending()) && slowPid !== null && alive(slowPid);

			// Act: don't release the last gate; only the RPC abort can finish the run normally.
			await probe.request({ type: "abort" });
			await probe.waitForSettlement(1);
			if (slowPid !== null) {
				await probe.waitForExit(slowPid);
			}
			await Bun.sleep(100);
			const beforeNextPrompt = probe.outcomes();
			await probe.request({
				type: "prompt",
				message: "Continue with independent work",
			});
			await probe.waitForSettlement(2);
			const history = await probe.request({ type: "get_messages" });

			// Assert: abort didn't wake the model or carry command data into the next prompt.
			expect({
				waitingForLiveShell,
				secondShellWasGated,
				slowExpired: probe.expired("slow"),
				failedExpired: probe.expired("failed"),
			}).toEqual({
				waitingForLiveShell: true,
				secondShellWasGated: true,
				slowExpired: false,
				failedExpired: false,
			});
			expect(
				history.command === "get_messages" &&
					history.data.messages.some(
						(message) =>
							message.role === "custom" &&
							message.customType === BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
					),
			).toBe(false);
			expect(probe.settlements().map(({ aborted }) => aborted)).toEqual([
				true,
				false,
			]);
			expect(beforeNextPrompt).toEqual([[], []]);
			expect(probe.outcomes()).toEqual([[], [], []]);
		} finally {
			await probe.close();
		}
	}, 25_000);
}
