import { isAbortError } from "../../shared/retry.ts";
import type { McpServerConfig, McpWrapperTimeouts } from "./config.ts";
import { McpRequestNotSentError } from "./errors.ts";
import type {
	McpServerToolList,
	McpToolSummary,
	PiToolRoute,
} from "./tool-catalog.ts";

const MILLISECONDS_PER_SECOND = 1_000;

export interface McpRequestOptions {
	readonly signal?: AbortSignal;
	readonly timeout?: number;
	readonly maxTotalTimeout?: number;
}

export interface McpClientLike {
	connect(options?: McpRequestOptions): Promise<void>;
	listTools(
		params?: { readonly cursor?: string },
		options?: McpRequestOptions,
	): Promise<{
		readonly tools: Array<{
			readonly name: string;
			readonly description?: string | undefined;
			readonly inputSchema: unknown;
		}>;
		readonly nextCursor?: string | undefined;
	}>;
	callTool(
		params: {
			readonly name: string;
			readonly arguments: Record<string, unknown>;
		},
		options?: McpRequestOptions,
	): Promise<unknown>;
	getInstructions(): string | undefined;
	close(): Promise<void>;
}

interface McpClientManagerOptions {
	readonly createClient: (
		serverKey: string,
		config: McpServerConfig,
	) => McpClientLike;
	readonly timeouts: McpWrapperTimeouts;
}

interface McpConnection {
	readonly client: McpClientLike;
	readonly config: McpServerConfig;
	activeCalls: number;
}

interface ServerFailure {
	readonly serverKey: string;
	readonly issue: string;
}

export interface ServerInstructions {
	readonly serverKey: string;
	readonly instructions: string;
}

type ServerDiscoveryResult =
	| {
			readonly kind: "valid";
			readonly serverToolList: McpServerToolList;
			readonly serverInstructions?: ServerInstructions;
	  }
	| { readonly kind: "failure"; readonly failure: ServerFailure };

/** Manages MCP clients, tool discovery, routing, and timeout cleanup. */
export class McpClientManager {
	private readonly connections = new Map<string, McpConnection>();
	private readonly connectPromises = new Map<string, Promise<McpConnection>>();
	private readonly connectingClients = new Map<string, McpClientLike>();
	private readonly createClient: McpClientManagerOptions["createClient"];
	private readonly timeouts: McpWrapperTimeouts;
	private closed = false;

	constructor(options: McpClientManagerOptions) {
		this.createClient = options.createClient;
		this.timeouts = options.timeouts;
	}

	async discoverServers(
		servers: Readonly<Record<string, McpServerConfig>>,
	): Promise<{
		readonly serverToolLists: readonly McpServerToolList[];
		readonly serverInstructions: readonly ServerInstructions[];
		readonly failures: readonly ServerFailure[];
	}> {
		const results = await Promise.all(
			Object.entries(servers).map(([serverKey, config]) =>
				this.discoverServer(serverKey, config),
			),
		);

		return {
			serverToolLists: results.flatMap((result) =>
				result.kind === "valid" ? [result.serverToolList] : [],
			),
			serverInstructions: results.flatMap((result) =>
				result.kind === "valid" && result.serverInstructions !== undefined
					? [result.serverInstructions]
					: [],
			),
			failures: results.flatMap((result) =>
				result.kind === "failure" ? [result.failure] : [],
			),
		};
	}

	async getConnection(
		serverKey: string,
		config: McpServerConfig,
	): Promise<McpClientLike> {
		return (await this.getOrCreateConnection(serverKey, config)).client;
	}

	async closeAll(): Promise<void> {
		this.closed = true;
		const clients = [
			...[...this.connections.values()].map((connection) => connection.client),
			...this.connectingClients.values(),
		];
		this.connections.clear();
		this.connectingClients.clear();
		this.connectPromises.clear();
		await Promise.all(clients.map((client) => client.close().catch(() => {})));
	}

	async callTool(
		route: PiToolRoute,
		config: McpServerConfig,
		args: Record<string, unknown>,
		callerSignal?: AbortSignal,
	): Promise<unknown> {
		if (isSignalAborted(callerSignal)) {
			throw toAbortError(callerSignal?.reason);
		}
		try {
			return await this.callToolOnce(route, config, args, callerSignal);
		} catch (error) {
			if (
				isSignalAborted(callerSignal) ||
				!(error instanceof McpRequestNotSentError)
			) {
				throw error;
			}
		}

		try {
			return await this.callToolOnce(route, config, args, callerSignal);
		} catch (error) {
			if (isSignalAborted(callerSignal)) {
				throw isAbortError(error) ? error : toAbortError(callerSignal?.reason);
			}
			if (isAbortError(error)) {
				throw error;
			}
			throw new Error(
				`MCP tool ${route.serverKey}/${route.mcpToolName} failed after one connection recovery attempt: ${formatError(error)}`,
				{ cause: error },
			);
		}
	}

	private async callToolOnce(
		route: PiToolRoute,
		config: McpServerConfig,
		args: Record<string, unknown>,
		callerSignal?: AbortSignal,
	): Promise<unknown> {
		const connection = await awaitWithAbort(
			this.getOrCreateConnection(route.serverKey, config),
			callerSignal,
		);
		connection.activeCalls += 1;
		try {
			return await withAbortTimeout({
				seconds: this.timeouts.callSeconds,
				operationName: `MCP tool ${route.serverKey}/${route.mcpToolName}`,
				callerSignal,
				operation: (signal) =>
					connection.client.callTool(
						{ name: route.mcpToolName, arguments: args },
						{
							signal,
							timeout: secondsToMilliseconds(this.timeouts.callSeconds),
							maxTotalTimeout: secondsToMilliseconds(
								this.timeouts.maxTotalSeconds,
							),
						},
					),
			});
		} catch (error) {
			if (
				!isSignalAborted(callerSignal) &&
				!isAbortError(error) &&
				(connection.activeCalls === 1 ||
					error instanceof McpRequestNotSentError)
			) {
				await this.closeConnection(route.serverKey, connection);
			}
			throw error;
		} finally {
			connection.activeCalls -= 1;
		}
	}

	private async discoverServer(
		serverKey: string,
		config: McpServerConfig,
	): Promise<ServerDiscoveryResult> {
		try {
			const connection = await this.getOrCreateConnection(serverKey, config);
			const instructions = connection.client.getInstructions();
			return {
				kind: "valid",
				serverToolList: {
					serverKey,
					tools: await this.fetchAllTools(connection.client),
				},
				...(instructions !== undefined && instructions.trim().length > 0
					? { serverInstructions: { serverKey, instructions } }
					: {}),
			};
		} catch (error) {
			await this.closeStoredConnection(serverKey);
			return {
				kind: "failure",
				failure: { serverKey, issue: formatError(error) },
			};
		}
	}

	private async getOrCreateConnection(
		serverKey: string,
		config: McpServerConfig,
	): Promise<McpConnection> {
		this.ensureOpen();
		const existing = this.connections.get(serverKey);
		if (existing !== undefined) {
			return existing;
		}

		const pending = this.connectPromises.get(serverKey);
		if (pending !== undefined) {
			return pending;
		}

		const promise = this.createConnection(serverKey, config);
		this.connectPromises.set(serverKey, promise);
		try {
			const connection = await promise;
			if (this.closed) {
				await connection.client.close().catch(() => {});
				throw new Error("MCP client manager is closed");
			}
			this.connections.set(serverKey, connection);
			return connection;
		} finally {
			this.connectPromises.delete(serverKey);
		}
	}

	private async createConnection(
		serverKey: string,
		config: McpServerConfig,
	): Promise<McpConnection> {
		this.ensureOpen();
		const client = this.createClient(serverKey, config);
		this.connectingClients.set(serverKey, client);
		try {
			await withAbortTimeout({
				seconds: this.timeouts.startupSeconds,
				operationName: `MCP server ${serverKey} startup`,
				operation: (signal) =>
					client.connect({
						signal,
						timeout: secondsToMilliseconds(this.timeouts.startupSeconds),
					}),
				onTimeout: async () => {
					await client.close();
				},
			});
			return { client, config, activeCalls: 0 };
		} catch (error) {
			await client.close().catch(() => {});
			throw error;
		} finally {
			this.connectingClients.delete(serverKey);
		}
	}

	private async fetchAllTools(
		client: McpClientLike,
	): Promise<readonly McpToolSummary[]> {
		return this.fetchToolPage(client, undefined, []);
	}

	private async fetchToolPage(
		client: McpClientLike,
		cursor: string | undefined,
		collected: readonly McpToolSummary[],
	): Promise<readonly McpToolSummary[]> {
		const page = await withAbortTimeout({
			seconds: this.timeouts.listToolsSeconds,
			operationName: "MCP tools/list",
			operation: (signal) =>
				client.listTools(cursor === undefined ? undefined : { cursor }, {
					signal,
					timeout: secondsToMilliseconds(this.timeouts.listToolsSeconds),
					maxTotalTimeout: secondsToMilliseconds(this.timeouts.maxTotalSeconds),
				}),
		});
		const tools = [...collected, ...page.tools];
		return page.nextCursor === undefined
			? tools
			: this.fetchToolPage(client, page.nextCursor, tools);
	}

	private ensureOpen(): void {
		if (this.closed) {
			throw new Error("MCP client manager is closed");
		}
	}

	private async closeStoredConnection(serverKey: string): Promise<void> {
		const connection = this.connections.get(serverKey);
		if (connection === undefined) {
			return;
		}
		await this.closeConnection(serverKey, connection);
	}

	private async closeConnection(
		serverKey: string,
		connection: McpConnection,
	): Promise<void> {
		if (this.connections.get(serverKey) !== connection) {
			return;
		}
		this.connections.delete(serverKey);
		await connection.client.close().catch(() => {});
	}
}

async function withAbortTimeout<T>(options: {
	readonly seconds: number;
	readonly operationName: string;
	readonly operation: (signal: AbortSignal) => Promise<T>;
	readonly onTimeout?: () => Promise<void>;
	readonly callerSignal?: AbortSignal | undefined;
}): Promise<T> {
	if (options.callerSignal?.aborted === true) {
		throw toAbortError(options.callerSignal.reason);
	}
	const controller = new AbortController();
	const timeoutError = new Error(
		`${options.operationName} timed out after ${options.seconds} seconds`,
	);
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort(timeoutError);
	}, secondsToMilliseconds(options.seconds));
	const onCallerAbort = (): void => {
		controller.abort(options.callerSignal?.reason);
	};
	options.callerSignal?.addEventListener("abort", onCallerAbort, {
		once: true,
	});

	try {
		return await options.operation(controller.signal);
	} catch (error) {
		if (timedOut) {
			await options.onTimeout?.();
			throw new Error(timeoutError.message, { cause: error });
		}
		throw error;
	} finally {
		clearTimeout(timeout);
		options.callerSignal?.removeEventListener("abort", onCallerAbort);
	}
}

async function awaitWithAbort<T>(
	promise: Promise<T>,
	callerSignal: AbortSignal | undefined,
): Promise<T> {
	if (callerSignal === undefined) {
		return promise;
	}
	if (callerSignal.aborted) {
		throw toAbortError(callerSignal.reason);
	}
	let onAbort: (() => void) | undefined;
	const abortPromise = new Promise<never>((_resolve, reject) => {
		onAbort = () => {
			reject(toAbortError(callerSignal.reason));
		};
		callerSignal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([promise, abortPromise]);
	} finally {
		if (onAbort !== undefined) {
			callerSignal.removeEventListener("abort", onAbort);
		}
	}
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function toAbortError(reason: unknown): Error {
	if (reason instanceof Error) {
		return reason;
	}
	if (typeof reason === "string" && reason.length > 0) {
		return new DOMException(reason, "AbortError");
	}
	return new DOMException("Operation aborted", "AbortError");
}

function secondsToMilliseconds(seconds: number): number {
	return seconds * MILLISECONDS_PER_SECOND;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
