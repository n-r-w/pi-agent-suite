import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { getOrCreateRpcBackgroundCoordinator } from "../../pi-package/shared/background-tasks/rpc-coordinator.ts";

/** Distinguishes the synthetic provider-delivery error from Pi lifecycle failures. */
export const FIXTURE_DELIVERY_FAILURE =
	"fixture background result delivery failed";

/** Keeps the tool loop active until the driver has observed the sibling shell. */
function armFatalDelivery(
	pi: ExtensionAPI,
	coordinator: ReturnType<typeof getOrCreateRpcBackgroundCoordinator>,
): void {
	const trigger = Promise.withResolvers<void>();
	pi.registerCommand("rpc-fixture-fail-delivery", {
		description: "Fail the test delivery during tool execution",
		handler: async () => trigger.resolve(),
	});
	pi.on("tool_execution_end", async (event, ctx) => {
		if (event.toolCallId !== "slow") {
			return;
		}
		const ticket = coordinator.attach("subagent").open("failing-observer", {});
		if (!ticket) {
			throw new Error("Fixture could not open a delivery ticket");
		}
		const signal = ctx.signal;
		await trigger.promise;
		ticket.fail(new Error(FIXTURE_DELIVERY_FAILURE));
		ctx.ui.notify(
			JSON.stringify({
				kind: "fixture-fatal",
				nativeAborted: signal?.aborted === true,
			}),
		);
	});
}

/** Registers managed policy and the RPC wake command without loading Subfleet. */
export function registerManagedRpcFixture(
	pi: ExtensionAPI,
	createCoordinator: typeof getOrCreateRpcBackgroundCoordinator,
	failDuringTool = false,
): void {
	pi.on("session_start", (_event, ctx) => {
		const coordinator = createCoordinator(pi);
		coordinator.selectManagedPolicy();
		if (failDuringTool) {
			armFatalDelivery(pi, coordinator);
		}
		coordinator.subscribe((snapshot) =>
			ctx.ui.notify(JSON.stringify({ kind: "fixture-progress", ...snapshot })),
		);
		pi.registerCommand("rpc-fixture-wake", {
			description: "Wake the test boundary",
			handler: async () => coordinator.cancel(),
		});
	});
}
