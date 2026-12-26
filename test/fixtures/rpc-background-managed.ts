import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { getOrCreateRpcBackgroundCoordinator } from "../../pi-package/shared/background-tasks/rpc-coordinator.ts";

/** Registers managed policy and the RPC wake command without loading Subfleet. */
export function registerManagedRpcFixture(
	pi: ExtensionAPI,
	createCoordinator: typeof getOrCreateRpcBackgroundCoordinator,
): void {
	pi.on("session_start", (_event, ctx) => {
		const coordinator = createCoordinator(pi);
		coordinator.selectManagedPolicy();
		coordinator.subscribe((snapshot) =>
			ctx.ui.notify(JSON.stringify({ kind: "fixture-progress", ...snapshot })),
		);
		pi.registerCommand("rpc-fixture-wake", {
			description: "Wake the test boundary",
			handler: async () => coordinator.cancel(),
		});
	});
}
