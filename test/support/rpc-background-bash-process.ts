import { expect } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import type {
	AgentSessionEvent,
	RpcCommand,
	RpcResponse,
} from "@earendil-works/pi-coding-agent";
import { withChildAgentProcessMarker } from "../../pi-package/shared/child-agent-environment";
import { waitForPolicy } from "./native-mcp-policy-process";
import { createTempDir } from "./temp-dir";

/** Pinned CLI and the two extensions loaded explicitly by the probe. */
const repository = join(import.meta.dir, "../..");
const cli = join(repository, "node_modules/.bin/pi");
const provider = join(
	repository,
	"test/fixtures/rpc-background-bash-provider.ts",
);
const extension = join(
	repository,
	"pi-package/extensions/background-tools/index.ts",
);

/** Fixture shell markers and the CLI's graceful shutdown budget. */
const pidLine = /^\d+\n$/;
const shutdownMs = 1_500;

/** Checks whether a shell started by this fixture still exists. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			return false;
		}
		throw error;
	}
}

/** Starts Pi without inheriting user configuration or credentials. */
function spawnPi(
	directory: string,
	child: boolean,
): ChildProcessWithoutNullStreams {
	const environment = {
		PATH: Bun.env["PATH"] ?? "/usr/bin:/bin",
		HOME: directory,
		XDG_CONFIG_HOME: join(directory, "config"),
		XDG_CACHE_HOME: join(directory, "cache"),
		XDG_DATA_HOME: join(directory, "data"),
		XDG_STATE_HOME: join(directory, "state"),
		TMPDIR: directory,
		PI_CODING_AGENT_DIR: join(directory, "agent"),
		PI_AGENT_SUITE_DIR: join(directory, "suite"),
		PI_SKIP_VERSION_CHECK: "1",
		// With Pi 1.11, presence disables catalog refresh; "0" is not CLI offline mode.
		PI_OFFLINE: "0",
		JITI_FS_CACHE: "0",
	};
	return spawn(
		cli,
		[
			"--mode",
			"rpc",
			"--no-session",
			"--no-extensions",
			"-e",
			join(directory, "provider.ts"),
			"-e",
			extension,
			"--provider",
			"rpc-background-fixture",
			"--model",
			"fake",
			"--tools",
			"bash",
		],
		{
			cwd: directory,
			env: child ? withChildAgentProcessMarker(environment) : environment,
			stdio: "pipe",
		},
	);
}

/** Collects wire records split on LF, including records that straddle stream chunks. */
function collectRecords(stdout: ChildProcessWithoutNullStreams["stdout"]) {
	const records: (AgentSessionEvent | RpcResponse)[] = [];
	let remainder = "";
	stdout.setEncoding("utf8").on("data", (text: string) => {
		const lines = (remainder + text).split("\n");
		remainder = lines.pop() ?? "";
		for (const line of lines) {
			records.push(JSON.parse(line) as AgentSessionEvent | RpcResponse);
		}
	});
	return records;
}

/** Correlates RPC responses and supplies bounded observations of the fixture. */
function connect(proc: ChildProcessWithoutNullStreams) {
	const records = collectRecords(proc.stdout);
	let diagnostics = "";
	let exited = false;
	proc.on("error", (error) => {
		diagnostics += String(error);
	});
	proc.stdin.on("error", (error) => {
		diagnostics += String(error);
	});
	proc.stderr.setEncoding("utf8").on("data", (text: string) => {
		diagnostics += text;
	});
	const closed = new Promise<void>((resolve) =>
		proc.once("close", () => {
			exited = true;
			resolve();
		}),
	);
	let commandId = 0;

	/** Waits for an observable milestone with a diagnostic deadline. */
	function wait<T>(label: string, find: () => T | undefined): Promise<T> {
		return waitForPolicy(
			() => {
				const found = find();
				if (found === undefined && exited) {
					throw new Error(`Pi exited before ${label}: ${diagnostics}`);
				}
				return found;
			},
			() =>
				`${label}; ${diagnostics}; tool results: ${JSON.stringify(records.flatMap((record) => (record.type === "tool_execution_end" ? [record.result] : [])))}`,
		);
	}
	return {
		records,
		wait,
		async request(command: RpcCommand) {
			const id = String(++commandId);
			proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
			const reply = await wait(command.type, () =>
				records.find(
					(record): record is RpcResponse =>
						record.type === "response" && record.id === id,
				),
			);
			if (!reply.success) {
				throw new Error(JSON.stringify(reply));
			}
			return reply;
		},
		async close() {
			proc.stdin.end();
			const watchdog = setTimeout(() => proc.kill("SIGKILL"), shutdownMs);
			try {
				await closed;
			} finally {
				clearTimeout(watchdog);
			}
		},
	};
}

/** Exposes the shell, provider and settlement milestones used by the scenarios. */
function observe(
	directory: string,
	{ records, request, wait }: ReturnType<typeof connect>,
) {
	const read = (name: string) => {
		const path = join(directory, name);
		return existsSync(path) ? readFileSync(path, "utf8") : "";
	};
	const settlements = () =>
		records.filter((record) => record.type === "agent_settled");
	const toolResult = (id: string) =>
		records.find(
			(record) =>
				record.type === "tool_execution_end" && record.toolCallId === id,
		);
	return {
		settlements,
		async pending() {
			const state = await request({ type: "get_state" });
			return state.command === "get_state" && state.data.isStreaming;
		},
		outcomes: () =>
			read("model-outcomes.jsonl")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as string[]),
		waitForEnd: (turn: number) =>
			wait(`low-level end after request ${turn}`, () =>
				Number(read("low-level-end")) === turn ? true : undefined,
			),
		waitForSettlement: (count: number) =>
			wait(`settlement ${count}`, () => settlements()[count - 1]),
		waitForExit: (pid: number) =>
			wait(`shell ${pid} exit`, () => (alive(pid) ? undefined : true)),
		waitForStart: (id: string) =>
			wait(`${id} shell start`, () => {
				const pid = read(`${id}.pid`);
				if (pidLine.test(pid)) {
					return Number(pid);
				}
				// An explicit rejection can finish without ever spawning a shell.
				const result = toolResult(id);
				return result?.type === "tool_execution_end" && result.isError
					? null
					: undefined;
			}),
		async handle(id: string) {
			const event = await wait(`${id} bash launch`, () => toolResult(id));
			if (event.type !== "tool_execution_end") {
				throw new Error("Expected tool result");
			}
			const data = (
				event.result as {
					structuredContent?: { backgrounded?: boolean; task_id?: string };
				}
			).structuredContent;
			expect(event.isError ? event.result : data).toMatchObject({
				backgrounded: true,
				task_id: expect.any(String),
			});
			return data?.task_id ?? "";
		},
	};
}

/** Drives one real Pi RPC session and keeps its shell gates and files isolated. */
export function startProbe(child: boolean, plan: ToolCall[][]) {
	const temp = createTempDir("rpc-background-bash-");
	const file = (name: string) => join(temp.path, name);
	const release = (id: string) => writeFileSync(file(`${id}.release`), "");
	writeFileSync(file("responses.json"), JSON.stringify(plan));
	writeFileSync(
		file("provider.ts"),
		`export { rpcBackgroundBashProvider as default } from ${JSON.stringify(provider)};`,
	);
	const rpc = connect(spawnPi(temp.path, child));
	return {
		...observe(temp.path, rpc),
		request: rpc.request,
		release,
		expired: (id: string) => existsSync(file(`${id}.expired`)),
		async close() {
			try {
				for (const call of plan.flat()) {
					release(call.id);
				}
			} finally {
				await rpc.close();
				temp.remove();
			}
		},
	};
}
