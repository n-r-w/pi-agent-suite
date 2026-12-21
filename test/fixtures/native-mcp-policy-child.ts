/** Emulates an unrelated extension that registers a server in delegated Pi. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Registers a tool and an MCP server only in the delegated child. */
export function registerPolicyChild(
	pi: ExtensionAPI,
	id: string | undefined,
): void {
	if (!id) {
		return;
	}
	pi.registerTool({
		name: "child_only_tool",
		label: "Child tool",
		description: "Fixture child tool",
		parameters: { type: "object", properties: {} },
		execute: async () => ({
			content: [{ type: "text", text: "child" }],
			details: {},
		}),
	});
	if (id === "sandboxed") {
		pi.registerMcpServer("extension_fixture", {
			command: process.execPath,
			args: ["-e", "process.exit(1)"],
			exposure: "codemode",
		});
	}
}
