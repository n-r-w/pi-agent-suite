import { describe, expect, test } from "bun:test";
import { type McpClientLike, McpClientManager } from "./client-manager.ts";
import type { McpServerConfig, McpWrapperTimeouts } from "./config.ts";
import { McpRequestNotSentError } from "./errors.ts";

const DEFAULT_TIMEOUTS: McpWrapperTimeouts = {
	startupSeconds: 30,
	listToolsSeconds: 15,
	callSeconds: 120,
	maxTotalSeconds: 180,
};

const STDIO_SERVER: McpServerConfig = {
	type: "stdio",
	command: "node",
	args: [],
	env: {},
};

class FakeMcpClient implements McpClientLike {
	readonly closeCalls: string[] = [];
	connectCalls = 0;
	listToolsCalls: Array<{
		readonly cursor: string | undefined;
		readonly timeout: number | undefined;
		readonly maxTotalTimeout: number | undefined;
	}> = [];
	callToolCalls: Array<{
		readonly name: string;
		readonly arguments: Record<string, unknown>;
		readonly timeout: number | undefined;
		readonly maxTotalTimeout: number | undefined;
	}> = [];
	listPages: Array<{
		readonly tools: Array<{
			readonly name: string;
			readonly inputSchema: unknown;
		}>;
		readonly nextCursor?: string;
	}> = [];
	callResult: unknown = { content: [{ type: "text", text: "ok" }] };
	instructions: string | undefined;

	async connect(_options?: {
		readonly signal?: AbortSignal;
		readonly timeout?: number;
	}): Promise<void> {
		this.connectCalls += 1;
	}

	async listTools(
		params: { readonly cursor?: string } | undefined,
		options: {
			readonly signal?: AbortSignal;
			readonly timeout?: number;
			readonly maxTotalTimeout?: number;
		},
	): Promise<{
		readonly tools: Array<{
			readonly name: string;
			readonly inputSchema: unknown;
		}>;
		readonly nextCursor?: string;
	}> {
		this.listToolsCalls.push({
			cursor: params?.cursor,
			timeout: options.timeout,
			maxTotalTimeout: options.maxTotalTimeout,
		});
		const page = this.listPages.shift();
		if (page === undefined) {
			return { tools: [] };
		}
		return page;
	}

	async callTool(
		params: {
			readonly name: string;
			readonly arguments: Record<string, unknown>;
		},
		options: {
			readonly signal?: AbortSignal;
			readonly timeout?: number;
			readonly maxTotalTimeout?: number;
		},
	): Promise<unknown> {
		this.callToolCalls.push({
			name: params.name,
			arguments: params.arguments,
			timeout: options.timeout,
			maxTotalTimeout: options.maxTotalTimeout,
		});
		return this.callResult;
	}

	getInstructions(): string | undefined {
		return this.instructions;
	}

	async close(): Promise<void> {
		this.closeCalls.push("close");
	}
}

function deferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
} {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

describe("mcp-wrapper client manager", () => {
	test("discovers paginated tools and applies startup/list timeouts", async () => {
		const client = new FakeMcpClient();
		client.listPages = [
			{
				tools: [{ name: "read", inputSchema: { type: "object" } }],
				nextCursor: "next",
			},
			{ tools: [{ name: "write", inputSchema: { type: "object" } }] },
		];
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: DEFAULT_TIMEOUTS,
		});

		const result = await manager.discoverServers({ files: STDIO_SERVER });

		expect(result.failures).toEqual([]);
		expect(result.serverToolLists).toEqual([
			{
				serverKey: "files",
				tools: [
					{ name: "read", inputSchema: { type: "object" } },
					{ name: "write", inputSchema: { type: "object" } },
				],
			},
		]);
		expect(client.connectCalls).toBe(1);
		expect(client.listToolsCalls).toEqual([
			{ cursor: undefined, timeout: 15_000, maxTotalTimeout: 180_000 },
			{ cursor: "next", timeout: 15_000, maxTotalTimeout: 180_000 },
		]);
	});

	test("returns initialize instructions discovered from connected servers", async () => {
		const client = new FakeMcpClient();
		client.instructions = "Use this server for file access.";
		client.listPages = [
			{ tools: [{ name: "read", inputSchema: { type: "object" } }] },
		];
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: DEFAULT_TIMEOUTS,
		});

		const result = await manager.discoverServers({ files: STDIO_SERVER });

		expect(result).toMatchObject({
			serverInstructions: [
				{
					serverKey: "files",
					instructions: "Use this server for file access.",
				},
			],
		});
	});

	test("continues discovery for healthy servers when another server fails", async () => {
		const healthy = new FakeMcpClient();
		healthy.listPages = [
			{ tools: [{ name: "search", inputSchema: { type: "object" } }] },
		];
		const failing = new FakeMcpClient();
		failing.connect = async () => {
			throw new Error("connection failed");
		};
		const clients = new Map([
			["docs", healthy],
			["bad", failing],
		]);
		const manager = new McpClientManager({
			createClient: (serverKey) =>
				clients.get(serverKey) ?? new FakeMcpClient(),
			timeouts: DEFAULT_TIMEOUTS,
		});

		const result = await manager.discoverServers({
			docs: STDIO_SERVER,
			bad: STDIO_SERVER,
		});

		expect(result.serverToolLists).toEqual([
			{
				serverKey: "docs",
				tools: [{ name: "search", inputSchema: { type: "object" } }],
			},
		]);
		expect(result.failures).toEqual([
			{ serverKey: "bad", issue: "connection failed" },
		]);
		expect(failing.closeCalls).toEqual(["close"]);
	});

	test("closes and removes the affected connection after list timeout", async () => {
		const client = new FakeMcpClient();
		client.listTools = async (_params, options) =>
			new Promise((_, reject) => {
				options.signal?.addEventListener("abort", () => {
					reject(new DOMException("This operation was aborted", "AbortError"));
				});
			});
		let createCalls = 0;
		let currentClient = client;
		const manager = new McpClientManager({
			createClient: () => {
				createCalls += 1;
				return currentClient;
			},
			timeouts: { ...DEFAULT_TIMEOUTS, listToolsSeconds: 0.001 },
		});

		const first = await manager.discoverServers({ files: STDIO_SERVER });
		const secondClient = new FakeMcpClient();
		secondClient.listPages = [{ tools: [] }];
		currentClient = secondClient;
		const second = await manager.discoverServers({ files: STDIO_SERVER });

		expect(first.failures).toEqual([
			{
				serverKey: "files",
				issue: "MCP tools/list timed out after 0.001 seconds",
			},
		]);
		expect(client.closeCalls).toEqual(["close"]);
		expect(second.failures).toEqual([]);
		expect(second.serverToolLists).toEqual([{ serverKey: "files", tools: [] }]);
		expect(createCalls).toBe(2);
	});

	test("reports the server and duration after startup timeout", async () => {
		const client = new FakeMcpClient();
		client.connect = async (options) =>
			new Promise((_, reject) => {
				options?.signal?.addEventListener("abort", () => {
					reject(options.signal?.reason);
				});
			});
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: { ...DEFAULT_TIMEOUTS, startupSeconds: 0.001 },
		});

		await expect(manager.getConnection("files", STDIO_SERVER)).rejects.toThrow(
			"MCP server files startup timed out after 0.001 seconds",
		);
		expect(client.closeCalls.length).toBeGreaterThan(0);
	});

	test("deduplicates concurrent connection attempts for the same server", async () => {
		const client = new FakeMcpClient();
		client.listPages = [{ tools: [] }];
		let createCalls = 0;
		const manager = new McpClientManager({
			createClient: () => {
				createCalls += 1;
				return client;
			},
			timeouts: DEFAULT_TIMEOUTS,
		});

		await Promise.all([
			manager.getConnection("files", STDIO_SERVER),
			manager.getConnection("files", STDIO_SERVER),
		]);

		expect(createCalls).toBe(1);
		expect(client.connectCalls).toBe(1);
	});

	test("closes all active connections and allows repeated cleanup", async () => {
		// Purpose: session cleanup must release every live MCP client and stay safe when called more than once.
		// Input and expected output: two connected servers are closed once each, and a second cleanup call does not close them again.
		// Edge case: repeated lifecycle cleanup must be idempotent.
		// Dependencies: this test uses only McpClientManager and fake MCP clients.
		const filesClient = new FakeMcpClient();
		const docsClient = new FakeMcpClient();
		const clients = new Map([
			["files", filesClient],
			["docs", docsClient],
		]);
		const manager = new McpClientManager({
			createClient: (serverKey) =>
				clients.get(serverKey) ?? new FakeMcpClient(),
			timeouts: DEFAULT_TIMEOUTS,
		});

		await Promise.all([
			manager.getConnection("files", STDIO_SERVER),
			manager.getConnection("docs", STDIO_SERVER),
		]);
		await manager.closeAll();
		await manager.closeAll();

		expect(filesClient.closeCalls).toEqual(["close"]);
		expect(docsClient.closeCalls).toEqual(["close"]);
	});

	test("closes a pending connection during cleanup and rejects later use", async () => {
		// Purpose: lifecycle cleanup must reach a client whose startup connect call has not finished yet.
		// Input and expected output: one pending connection is closed during cleanup, then the pending getConnection call rejects after connect resolves.
		// Edge case: connection creation can complete after cleanup starts.
		// Dependencies: this test uses only McpClientManager, a deferred fake client, and no real process.
		const connected = deferred<void>();
		const client = new FakeMcpClient();
		client.connect = async () => connected.promise;
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: DEFAULT_TIMEOUTS,
		});

		const connectionPromise = manager.getConnection("files", STDIO_SERVER);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await manager.closeAll();
		connected.resolve();

		await expect(connectionPromise).rejects.toThrow(
			"MCP client manager is closed",
		);
		expect(client.closeCalls).toEqual(["close", "close"]);
		await expect(manager.getConnection("files", STDIO_SERVER)).rejects.toThrow(
			"MCP client manager is closed",
		);
	});

	test("calls the routed MCP tool with call and total timeouts", async () => {
		const client = new FakeMcpClient();
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: DEFAULT_TIMEOUTS,
		});

		const result = await manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{ path: "/tmp/a" },
		);

		expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(client.callToolCalls).toEqual([
			{
				name: "read",
				arguments: { path: "/tmp/a" },
				timeout: 120_000,
				maxTotalTimeout: 180_000,
			},
		]);
	});

	test("shares one recovered connection across concurrent unsent calls", async () => {
		const disconnected = new FakeMcpClient();
		disconnected.callTool = async () => {
			throw new McpRequestNotSentError("connection unavailable");
		};
		const recovered = new FakeMcpClient();
		let createCalls = 0;
		const manager = new McpClientManager({
			createClient: () => (++createCalls === 1 ? disconnected : recovered),
			timeouts: DEFAULT_TIMEOUTS,
		});
		const route = { serverKey: "files", mcpToolName: "read" };

		await expect(
			Promise.all([
				manager.callTool(route, STDIO_SERVER, { path: "/tmp/a" }),
				manager.callTool(route, STDIO_SERVER, { path: "/tmp/b" }),
			]),
		).resolves.toEqual([recovered.callResult, recovered.callResult]);
		expect(createCalls).toBe(2);
		expect(disconnected.closeCalls).toEqual(["close"]);
		expect(recovered.callToolCalls).toHaveLength(2);
		expect(recovered.callToolCalls.map((call) => call.arguments)).toEqual(
			expect.arrayContaining([{ path: "/tmp/a" }, { path: "/tmp/b" }]),
		);
	});

	test.each([
		"connect",
		"call",
	] as const)("reports a failed recovery during %s without another attempt", async (failureStage) => {
		const disconnected = new FakeMcpClient();
		disconnected.callTool = async () => {
			throw new McpRequestNotSentError("connection unavailable");
		};
		const failedRecovery = new FakeMcpClient();
		const recoveryError = new McpRequestNotSentError(
			"fixture recovery failure",
		);
		if (failureStage === "connect") {
			failedRecovery.connect = async () => {
				throw recoveryError;
			};
		} else {
			failedRecovery.callTool = async () => {
				throw recoveryError;
			};
		}
		let createCalls = 0;
		const manager = new McpClientManager({
			createClient: () => (++createCalls === 1 ? disconnected : failedRecovery),
			timeouts: DEFAULT_TIMEOUTS,
		});

		await expect(
			manager.callTool(
				{ serverKey: "files", mcpToolName: "read" },
				STDIO_SERVER,
				{},
			),
		).rejects.toMatchObject({
			message:
				"MCP tool files/read failed after one connection recovery attempt: fixture recovery failure",
			cause: recoveryError,
		});
		expect(createCalls).toBe(2);
		expect(disconnected.closeCalls).toEqual(["close"]);
		expect(failedRecovery.closeCalls.length).toBeGreaterThan(0);
	});

	test("closes and replaces the affected connection after call failure", async () => {
		// Purpose: a failed tool call must not leave a dead MCP client cached for later calls.
		// Input and expected output: the first client throws once, is closed, and the next call uses a new client.
		// Edge case: the failed call is not retried automatically, so side-effecting MCP tools are not duplicated.
		// Dependencies: this test uses only McpClientManager and fake MCP clients.
		const failedClient = new FakeMcpClient();
		let failedCallCount = 0;
		failedClient.callTool = async () => {
			failedCallCount += 1;
			throw new Error("server process closed");
		};
		const replacementClient = new FakeMcpClient();
		const clients = [failedClient, replacementClient];
		let createCalls = 0;
		const manager = new McpClientManager({
			createClient: () => {
				const client = clients[createCalls];
				createCalls += 1;
				if (client === undefined) {
					throw new Error("unexpected client creation");
				}
				return client;
			},
			timeouts: DEFAULT_TIMEOUTS,
		});

		await expect(
			manager.callTool(
				{ serverKey: "files", mcpToolName: "read" },
				STDIO_SERVER,
				{},
			),
		).rejects.toThrow("server process closed");
		const result = await manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{},
		);

		expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(failedClient.closeCalls).toEqual(["close"]);
		expect(failedCallCount).toBe(1);
		expect(replacementClient.callToolCalls).toHaveLength(1);
		expect(createCalls).toBe(2);
	});

	test("closes the affected connection after SDK timeout rejection", async () => {
		const client = new FakeMcpClient();
		client.callTool = async () => {
			throw new Error("Request timed out");
		};
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: DEFAULT_TIMEOUTS,
		});

		await expect(
			manager.callTool(
				{ serverKey: "files", mcpToolName: "read" },
				STDIO_SERVER,
				{},
			),
		).rejects.toThrow("Request timed out");
		expect(client.closeCalls).toEqual(["close"]);
	});

	test("closes the affected connection after call timeout", async () => {
		const client = new FakeMcpClient();
		const abortError = new DOMException(
			"This operation was aborted",
			"AbortError",
		);
		let callSignal: AbortSignal | undefined;
		client.callTool = async (_params, options) =>
			new Promise((_, reject) => {
				callSignal = options.signal;
				options.signal?.addEventListener("abort", () => {
					reject(abortError);
				});
			});
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: { ...DEFAULT_TIMEOUTS, callSeconds: 0.001 },
		});

		await expect(
			manager.callTool(
				{ serverKey: "files", mcpToolName: "read" },
				STDIO_SERVER,
				{},
			),
		).rejects.toMatchObject({
			message: "MCP tool files/read timed out after 0.001 seconds",
			cause: abortError,
		});
		expect(callSignal?.reason).toMatchObject({
			message: "MCP tool files/read timed out after 0.001 seconds",
		});
		expect(client.closeCalls).toEqual(["close"]);
	});

	test.each([
		"manager",
		"SDK",
	] as const)("a timeout does not interrupt a concurrent call ($0)", async (source) => {
		const client = new FakeMcpClient();
		const started = deferred<void>();
		const releaseSlowCall = deferred<void>();
		const secondStarted = deferred<void>();
		const secondCall = deferred<string>();
		client.close = async () => secondCall.resolve("connection closed");
		client.callTool = async (params, { signal }) => {
			if (params.name === "second") {
				secondStarted.resolve();
				signal?.addEventListener(
					"abort",
					() => secondCall.resolve("second call timed out"),
					{ once: true },
				);
				return secondCall.promise;
			}
			started.resolve();
			if (source === "SDK") {
				await releaseSlowCall.promise;
				throw new Error("Request timed out");
			}
			return new Promise((_, reject) =>
				signal?.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				}),
			);
		};
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: { ...DEFAULT_TIMEOUTS, callSeconds: 0.2 },
		});
		const slow = manager.callTool(
			{ serverKey: "files", mcpToolName: "slow" },
			STDIO_SERVER,
			{},
		);
		const failure = slow.catch((error: unknown) => error);
		await started.promise;
		if (source === "manager") {
			await Bun.sleep(50);
		}
		const concurrent = manager.callTool(
			{ serverKey: "files", mcpToolName: "second" },
			STDIO_SERVER,
			{},
		);
		await secondStarted.promise;
		releaseSlowCall.resolve();
		expect(await failure).toMatchObject({
			message: expect.stringContaining("timed out"),
		});
		secondCall.resolve("second result");
		await expect(concurrent).resolves.toBe("second result");
		await manager.closeAll();
	});

	test("forwards caller AbortSignal, rejects pre-aborted calls, and skips recovery on abort", async () => {
		const client = new FakeMcpClient();
		let createCalls = 0;
		let removeListenerCalls = 0;
		const manager = new McpClientManager({
			createClient: () => {
				createCalls += 1;
				return client;
			},
			timeouts: DEFAULT_TIMEOUTS,
		});

		const preAborted = new AbortController();
		preAborted.abort(new DOMException("pre-aborted", "AbortError"));
		await expect(
			manager.callTool(
				{ serverKey: "files", mcpToolName: "read" },
				STDIO_SERVER,
				{},
				preAborted.signal,
			),
		).rejects.toThrow("pre-aborted");
		expect(createCalls).toBe(0);

		const abortController = new AbortController();
		const origRemove = abortController.signal.removeEventListener.bind(
			abortController.signal,
		);
		abortController.signal.removeEventListener = ((
			...args: Parameters<AbortSignal["removeEventListener"]>
		) => {
			removeListenerCalls += 1;
			return origRemove(...args);
		}) as AbortSignal["removeEventListener"];

		client.callTool = async (_params, options) =>
			new Promise((_, reject) => {
				options.signal?.addEventListener("abort", () => {
					reject(new McpRequestNotSentError("aborted mid-call"));
				});
			});

		const pending = manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{},
			abortController.signal,
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		abortController.abort(new DOMException("cancelled by user", "AbortError"));

		await expect(pending).rejects.toThrow();
		expect(createCalls).toBe(1);
		expect(removeListenerCalls).toBeGreaterThanOrEqual(1);
		expect(client.closeCalls).toEqual([]);
	});

	test("aborts pending connect wait for cancelled caller without breaking concurrent caller", async () => {
		const connectGate = deferred<void>();
		const client = new FakeMcpClient();
		client.connect = async () => connectGate.promise;
		const manager = new McpClientManager({
			createClient: () => client,
			timeouts: DEFAULT_TIMEOUTS,
		});

		const cancelled = new AbortController();
		const firstCall = manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{ id: 1 },
			cancelled.signal,
		);
		const secondCall = manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{ id: 2 },
		);

		cancelled.abort(new DOMException("caller aborted", "AbortError"));
		await expect(firstCall).rejects.toThrow("caller aborted");

		connectGate.resolve();
		await expect(secondCall).resolves.toEqual({
			content: [{ type: "text", text: "ok" }],
		});
	});

	test("rejects with AbortError when callerSignal aborts during second recovery attempt", async () => {
		const client1 = new FakeMcpClient();
		const client2 = new FakeMcpClient();
		let attempt = 0;
		client1.callTool = async () => {
			throw new McpRequestNotSentError("connection closed before send");
		};
		client2.callTool = async (_params, options) =>
			new Promise((_, reject) => {
				options.signal?.addEventListener(
					"abort",
					() => {
						reject(
							options.signal?.reason ??
								new DOMException("aborted during recovery", "AbortError"),
						);
					},
					{ once: true },
				);
			});

		const manager = new McpClientManager({
			createClient: () => {
				attempt += 1;
				return attempt === 1 ? client1 : client2;
			},
			timeouts: DEFAULT_TIMEOUTS,
		});

		const abortController = new AbortController();
		const pending = manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{},
			abortController.signal,
		);

		await new Promise((resolve) => setTimeout(resolve, 10));
		abortController.abort(new DOMException("cancelled on retry", "AbortError"));

		let caught: unknown;
		try {
			await pending;
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).name).toBe("AbortError");
		expect((caught as Error).message).toBe("cancelled on retry");
	});

	test("cancelling one callTool caller does not close shared connection or break concurrent caller", async () => {
		const client = new FakeMcpClient();
		let createCalls = 0;
		const callBGate = deferred<{
			content: Array<{ type: "text"; text: string }>;
		}>();
		client.callTool = async (params, options) => {
			if (params.arguments?.["id"] === "a") {
				return new Promise((_, reject) => {
					options.signal?.addEventListener(
						"abort",
						() => {
							reject(new DOMException("caller A aborted", "AbortError"));
						},
						{ once: true },
					);
				});
			}
			return callBGate.promise;
		};
		const manager = new McpClientManager({
			createClient: () => {
				createCalls += 1;
				return client;
			},
			timeouts: DEFAULT_TIMEOUTS,
		});

		const abortA = new AbortController();
		const callA = manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{ id: "a" },
			abortA.signal,
		);
		const callB = manager.callTool(
			{ serverKey: "files", mcpToolName: "read" },
			STDIO_SERVER,
			{ id: "b" },
		);

		await new Promise((resolve) => setTimeout(resolve, 10));
		abortA.abort(new DOMException("caller A aborted", "AbortError"));
		await expect(callA).rejects.toThrow("caller A aborted");
		expect(client.closeCalls).toEqual([]);

		callBGate.resolve({ content: [{ type: "text", text: "from-b" }] });
		await expect(callB).resolves.toEqual({
			content: [{ type: "text", text: "from-b" }],
		});
		expect(createCalls).toBe(1);
		expect(client.closeCalls).toEqual([]);
	});
});
