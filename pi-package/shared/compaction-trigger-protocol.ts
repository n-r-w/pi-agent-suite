import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Queries the trigger synchronously before Pi publishes its hidden interruption message. */
const INTERRUPTION_QUERY_CHANNEL =
	"pi-agent-suite:compaction-trigger:interrupting";

/** Carries the trigger's answer across Pi's separately loaded extensions. */
interface InterruptionQuery {
	active: boolean;
}

/** Exposes the trigger's current interruption state to other extensions in the session. */
export function registerCompactionInterruptionStatus(
	pi: ExtensionAPI,
	isActive: () => boolean,
): void {
	pi.events?.on(INTERRUPTION_QUERY_CHANNEL, (data) => {
		if (typeof data === "object" && data !== null && "active" in data) {
			data.active = isActive();
		}
	});
}

/** Returns whether compaction-trigger is interrupting the current run to resume it later. */
export function isCompactionInterruptionActive(pi: ExtensionAPI): boolean {
	const query: InterruptionQuery = { active: false };
	pi.events?.emit(INTERRUPTION_QUERY_CHANNEL, query);
	return query.active;
}

/** Identifies the hidden message that keeps a child invocation open during threshold compaction. */
export const COMPACTION_TRIGGER_INTERRUPTION_TYPE =
	"compaction-trigger-interruption";

/** Identifies the hidden message that starts the post-compaction agent run. */
export const COMPACTION_TRIGGER_CONTINUATION_TYPE =
	"compaction-trigger-continuation";

/** Detects the package-internal interruption marker in a Pi RPC message event. */
export function isCompactionTriggerInterruptionMessage(
	message: unknown,
): boolean {
	return (
		typeof message === "object" &&
		message !== null &&
		Reflect.get(message, "role") === "custom" &&
		Reflect.get(message, "customType") === COMPACTION_TRIGGER_INTERRUPTION_TYPE
	);
}
