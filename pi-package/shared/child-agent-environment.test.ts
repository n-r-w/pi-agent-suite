import { expect, test } from "bun:test";
import {
	CHILD_AGENT_PROCESS_ENV,
	COUNCIL_TOOL_ALLOWLIST_ENV,
	scrubOwnedChildAgentEnv,
} from "./child-agent-environment";
import { SUBAGENT_AGENT_FILE_ENV } from "./subagent-environment";

// Children inherit unrelated variables but never stale policy transport keys.
test("scrubs child-owned keys without changing the source environment", () => {
	// Arrange
	const env = {
		[SUBAGENT_AGENT_FILE_ENV]: "/fixture/agent.md",
		[COUNCIL_TOOL_ALLOWLIST_ENV]: '["read"]',
		[CHILD_AGENT_PROCESS_ENV]: "1",
		pi_subagent_future: "stale",
		Pi_CoUnCiL_future: "stale",
		PI_COUNCILOR: "preserved",
		MISSING: undefined,
		EMPTY: "",
	};

	// Act
	const scrubbed = scrubOwnedChildAgentEnv(env);

	// Assert
	expect(SUBAGENT_AGENT_FILE_ENV).toBe("PI_SUBAGENT_AGENT_FILE");
	expect(COUNCIL_TOOL_ALLOWLIST_ENV).toBe("PI_COUNCIL_TOOL_ALLOWLIST");
	expect(scrubbed).toEqual({
		[CHILD_AGENT_PROCESS_ENV]: "1",
		PI_COUNCILOR: "preserved",
		EMPTY: "",
	});
	expect(env[SUBAGENT_AGENT_FILE_ENV]).toBe("/fixture/agent.md");
});
