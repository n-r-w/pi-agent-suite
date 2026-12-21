import { expect, test } from "bun:test";
import {
	withIsolatedAgentDir,
	writeEnabledConfig,
} from "../../../test/extensions/convene-council/support/environment";
import { createContext } from "../../../test/extensions/convene-council/support/fakes";
import { createModel } from "../../../test/extensions/convene-council/support/models";
import { executeConveneCouncil } from "./loop";
import type { ExecuteConveneCouncilOptions } from "./types";

/** Creates a council invocation whose participant factory records unexpected launches. */
function arrangeCouncil() {
	const ctx = createContext([createModel("test", "model")]);
	let launches = 0;
	const options: ExecuteConveneCouncilOptions = {
		ctx: ctx as unknown as ExecuteConveneCouncilOptions["ctx"],
		toolCallId: "call-native-refresh",
		params: { question: "Test" },
		currentThinkingLevel: undefined,
		contextFiles: [],
		availableTools: [
			{
				name: "read",
				description: "read a file",
				parameters: {},
				exposure: "direct",
				sourceInfo: {
					path: "test:read",
					source: "test",
					scope: "temporary",
					origin: "top-level",
				},
			},
		],
		signal: undefined,
		recordCost: () => undefined,
		resolveStartupPlan: () => ({ extensionArgs: [], env: {} }),
		async createParticipantRunner() {
			launches += 1;
			throw new Error("unexpected participant launch");
		},
	};
	return { ctx, options, launches: () => launches };
}

test("rejects a definite local typo before waiting for native tools", async () => {
	// A miss for the earlier MCP wildcard must not hide a local typo.
	await withIsolatedAgentDir(async (agentDir) => {
		// Arrange.
		await writeEnabledConfig(agentDir, { tools: ["mcp__*", "reed"] });
		const { options, launches } = arrangeCouncil();
		let refreshes = 0;
		// Act.
		const result = executeConveneCouncil({
			...options,
			async refreshNativeMcpTools() {
				refreshes += 1;
				return { status: "aborted" };
			},
		});
		// Assert.
		await expect(result).rejects.toThrow(
			"convene_council: tool pattern reed did not match any available tool",
		);
		expect(refreshes).toBe(0);
		expect(launches()).toBe(0);
	});
});

test("reports native MCP timeout before launching a participant", async () => {
	// Timeout must reach both the tool caller and the UI.
	await withIsolatedAgentDir(async (agentDir) => {
		// Arrange.
		await writeEnabledConfig(agentDir, { tools: ["mcp__docs__*"] });
		const { ctx, options, launches } = arrangeCouncil();
		const issue =
			"timed out waiting for native MCP tools matching mcp__docs__*";
		// Act.
		const result = executeConveneCouncil({
			...options,
			async refreshNativeMcpTools() {
				return { status: "timed_out", issue };
			},
		});
		// Assert.
		await expect(result).rejects.toThrow(`convene_council: ${issue}`);
		expect(ctx.notifications).toEqual([
			{ message: `[convene-council] ${issue}`, type: "warning" },
		]);
		expect(launches()).toBe(0);
	});
});

test("stops quietly when native MCP readiness is aborted", async () => {
	// The task signal reaches the wait, and abort does not report a policy failure.
	await withIsolatedAgentDir(async (agentDir) => {
		// Arrange.
		await writeEnabledConfig(agentDir, { tools: ["mcp__docs__*"] });
		const { ctx, options, launches } = arrangeCouncil();
		const controller = new AbortController();
		let receivedSignal: AbortSignal | undefined;
		// Act.
		const result = await executeConveneCouncil({
			...options,
			signal: controller.signal,
			async refreshNativeMcpTools(_patterns, signal) {
				receivedSignal = signal;
				controller.abort();
				return { status: "aborted" };
			},
		});
		// Assert.
		expect(result.isError).toBe(true);
		expect(receivedSignal).toBe(controller.signal);
		expect(ctx.notifications).toHaveLength(0);
		expect(launches()).toBe(0);
	});
});
