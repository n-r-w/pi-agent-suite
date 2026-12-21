/** Hosts bounded real Pi print and RPC processes for the policy fixture. */
import { type SpawnOptionsWithoutStdio, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Deadlines for a normal request, graceful shutdown, and polling observations. */
const REQUEST_MS = 7000;
const SHUTDOWN_MS = 1500;
const POLL_MS = 15;

/** Runs Pi with an isolated environment and tracks children for fixture cleanup. */
export function createPolicyRunner(
	cli: string,
	args: string[],
	options: SpawnOptionsWithoutStdio,
) {
	const processes = new Set<() => Promise<void>>();
	function start(extra: string[]) {
		const child = spawn(cli, [...args, ...extra], {
			...options,
			stdio: "pipe",
		});
		let stderr = "";
		let spawnError: Error | undefined;
		child.on("error", (error) => {
			spawnError = error;
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		child.stdin.on("error", () => {
			/* An early CLI exit is reported by the command observer. */
		});
		const done = new Promise<number | null>((resolve) =>
			child.once("close", resolve),
		);
		const close = async () => {
			child.stdin.end();
			const watchdog = setTimeout(() => child.kill("SIGKILL"), SHUTDOWN_MS);
			await done;
			clearTimeout(watchdog);
		};
		processes.add(close);
		done.then(() => processes.delete(close));
		return {
			child,
			done,
			close,
			stderr: () => stderr,
			spawnError: () => spawnError,
		};
	}
	return {
		async print(extra: string[], prompt = "probe", timeout = REQUEST_MS) {
			const process = start([...extra, "-p", prompt]);
			process.child.stdin.end();
			process.child.stdout.resume();
			const watchdog = setTimeout(() => process.child.kill("SIGKILL"), timeout);
			try {
				const status = await process.done;
				return { status, stderr: process.stderr() };
			} finally {
				clearTimeout(watchdog);
			}
		},
		rpc(extra: string[] = []) {
			return readPolicyRpc(start([...extra, "--mode", "rpc"]));
		},
		async close() {
			await Promise.all([...processes].map((close) => close()));
		},
	};
}

/** Reads Pi RPC responses and waits for model work to settle after each prompt. */
function readPolicyRpc({
	child,
	close,
	stderr,
	spawnError,
}: {
	child: ReturnType<typeof spawn>;
	close: () => Promise<void>;
	stderr: () => string;
	spawnError: () => Error | undefined;
}) {
	if (!child.stdout || !child.stdin) {
		throw new Error("Missing piped Pi RPC streams");
	}
	const stdin = child.stdin;
	const reader = createInterface({ input: child.stdout });
	const events: Record<string, unknown>[] = [];
	reader.on("line", (line) => {
		if (line.startsWith("{")) {
			events.push(JSON.parse(line) as Record<string, unknown>);
		}
	});
	child.once("close", () => reader.close());
	let counter = 0;
	function observe(
		predicate: (event: Record<string, unknown>) => boolean,
		timeout: number,
		from = 0,
	) {
		return waitForPolicy(
			() => {
				const event = events.slice(from).find(predicate);
				if (
					!event &&
					(spawnError() || child.exitCode !== null || child.signalCode !== null)
				) {
					throw new Error(`Pi exited: ${spawnError()?.message ?? stderr()}`);
				}
				return event;
			},
			stderr,
			timeout,
		);
	}
	return {
		async prompt(message: string, timeout = REQUEST_MS) {
			const from = events.length;
			const id = String(++counter);
			stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
			const response = await observe(
				(event) => event["id"] === id && event["type"] === "response",
				timeout,
				from,
			);
			if (response["success"] !== true) {
				throw new Error(JSON.stringify(response));
			}
			if (!message.startsWith("/")) {
				await observe(
					(event) => event["type"] === "agent_settled",
					timeout,
					from,
				);
			}
		},
		close,
		stderr,
		notifications: () =>
			events.flatMap((event) =>
				event["method"] === "notify" && typeof event["message"] === "string"
					? [event["message"]]
					: [],
			),
	};
}

/** Polls only for the stated observable condition, with a bounded deadline. */
export function waitForPolicy<T>(
	find: () => T | undefined,
	diagnostic: () => string,
	timeout = REQUEST_MS,
): Promise<T> {
	return new Promise((resolve, reject) => {
		const poll = setInterval(check, POLL_MS);
		const timer = setTimeout(
			() =>
				finish(
					undefined,
					new Error(`Timed out waiting for fixture: ${diagnostic()}`),
				),
			timeout,
		);
		function finish(value: T | undefined, error?: unknown) {
			clearInterval(poll);
			clearTimeout(timer);
			if (value !== undefined) {
				resolve(value);
			} else {
				reject(error);
			}
		}
		function check() {
			try {
				const value = find();
				if (value !== undefined) {
					finish(value);
				}
			} catch (error) {
				finish(undefined, error);
			}
		}
		check();
	});
}
