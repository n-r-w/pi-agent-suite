import { isChildAgentProcess } from "../../shared/child-agent-environment";
import { SUBAGENT_AGENT_ID_ENV } from "../../shared/subagent-environment";

/** Detects Suite child processes, including workers carrying only the legacy ID. */
export function isChildSubagentProcess(): boolean {
	return (
		isChildAgentProcess(process.env) ||
		process.env[SUBAGENT_AGENT_ID_ENV] !== undefined
	);
}
