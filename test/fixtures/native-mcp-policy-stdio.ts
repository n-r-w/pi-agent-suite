/** Provides local MCP endpoints with observable initialization and tool dispatch. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { FixtureRequest } from "../support/mcp-server";

/** Configures the endpoint independently in each Pi process. */
const [, , server = "docs", mode = "healthy", log = "", delay = "0"] =
	process.argv;
/** Lists the endpoint's tool names. */
const tools: Record<string, string[]> = {
	docs: ["search", "read_page"],
	secret: ["dump"],
	direct_srv: ["ping"],
	def_srv: ["lookup"],
	down: ["lookup"],
	hung: ["lookup"],
};

/** Records inbound requests and the point where initialization completed. */
function record(event: string): void {
	appendFileSync(log, `${server}:${event}\n`);
}

/** Answers the MCP client without making network calls. */
async function reply(request: FixtureRequest): Promise<void> {
	if (request.id === undefined) {
		return;
	}
	let result: unknown;
	switch (request.method) {
		case "initialize":
			record("initialize");
			if (mode === "hung") {
				return;
			}
			await Bun.sleep(Number(delay));
			if (mode === "down") {
				process.exit(1);
			}
			record("ready");
			result = {
				protocolVersion: "2025-11-25",
				capabilities: { tools: {}, resources: {} },
				serverInfo: { name: server, version: "1" },
			};
			break;
		case "tools/list":
			result = {
				tools: (tools[server] ?? []).map((name) => ({
					name,
					description: `${server} ${name}`,
					inputSchema: { type: "object", properties: {} },
				})),
			};
			break;
		case "tools/call": {
			const name = (request.params as { name?: string }).name;
			record(`call:${name}`);
			result = { content: [{ type: "text", text: `${server}:${name}` }] };
			break;
		}
		case "resources/list":
			record("resources/list");
			result = { resources: [{ uri: "fixture://note", name: "note" }] };
			break;
		default:
			return;
	}
	process.stdout.write(
		`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`,
	);
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	await reply(JSON.parse(line) as FixtureRequest);
});
