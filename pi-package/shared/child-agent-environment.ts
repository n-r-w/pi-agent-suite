/** Environment variable that marks a child pi or agent process. */
export const CHILD_AGENT_PROCESS_ENV = "PI_AGENT_SUITE_CHILD_AGENT_PROCESS";

/** Environment value that enables the shared child agent process marker. */
export const CHILD_AGENT_PROCESS_ENV_VALUE = "1";

/** Carries a council participant's exact tool ceiling as JSON. */
export const COUNCIL_TOOL_ALLOWLIST_ENV = "PI_COUNCIL_TOOL_ALLOWLIST";

/** Copies defined environment values except stale subagent and council transport keys. */
export function scrubOwnedChildAgentEnv(
	env: NodeJS.ProcessEnv,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter((entry): entry is [string, string] => {
			const [key, value] = entry;
			// Windows environment keys are case-insensitive.
			const upper = key.toUpperCase();
			return (
				value !== undefined &&
				!upper.startsWith("PI_SUBAGENT_") &&
				!upper.startsWith("PI_COUNCIL_")
			);
		}),
	);
}

/** Returns a child-agent environment copy with the shared child process marker. */
export function withChildAgentProcessMarker(
	env: Record<string, string>,
): Record<string, string> {
	return {
		...env,
		[CHILD_AGENT_PROCESS_ENV]: CHILD_AGENT_PROCESS_ENV_VALUE,
	};
}

/** Returns true when the supplied environment marks a child agent process. */
export function isChildAgentProcess(env: NodeJS.ProcessEnv): boolean {
	return env[CHILD_AGENT_PROCESS_ENV] === CHILD_AGENT_PROCESS_ENV_VALUE;
}
