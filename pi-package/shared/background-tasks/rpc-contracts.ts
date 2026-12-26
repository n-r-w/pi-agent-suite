import type { CustomMessageEntryDraft } from "@earendil-works/pi-coding-agent";

/** Independent pending-work namespaces. */
export type RpcBackgroundCategory = "command" | "subagent";

/** Pending work only; buffered results do not count. */
export interface RpcBackgroundSnapshot {
	/** Whether the boundary is parked for a result. */
	readonly waiting: boolean;
	/** Number of pending shell commands. */
	readonly commands: number;
	/** Number of pending delegated results. */
	readonly subagents: number;
}

/** Source-specific teardown and optional verification of the launching run. */
export interface RpcBackgroundTicketHooks {
	/** Cancels outstanding source work, without changing delegated stop scope. */
	readonly onCancel?: () => void;
	/** Joins resource cleanup, even when delivery has already finished. */
	readonly cleanup?: () => void | Promise<void>;
	/** When supplied, admission requires this exact live Pi run signal. */
	readonly runSignal?: AbortSignal;
}

/** A single terminal transition for one pending result. */
export interface RpcBackgroundTicket {
	/** Request-scoped cancellation signal, valid across Pi continuations. */
	readonly signal: AbortSignal;
	/** Retires the ticket and buffers an attributed history draft. */
	publish(draft: CustomMessageEntryDraft): void;
	/** Retires without adding model input. */
	retire(): void;
	/** Reports an infrastructure failure, not an ordinary failed task. */
	fail(error: unknown): void;
}

/** Source attachment for one category in the current Pi session. */
export interface RpcBackgroundSource {
	/** Opens work in the live request; returns undefined for duplicate or unavailable admission. */
	open(
		key: string,
		hooks: RpcBackgroundTicketHooks,
	): RpcBackgroundTicket | undefined;
}

/** Shared lifecycle owner. Managed hosts must pair native abort with cancel before
 * stopping, replacing, or quitting a parked session; native abort waits for idle. */
export interface RpcBackgroundCoordinator {
	/** Wire-compatible controller version. */
	readonly version: number;
	/** Selects first-ready scheduling before the first request. */
	selectManagedPolicy(): void;
	/** Attaches an independent source to the current session. */
	attach(category: RpcBackgroundCategory): RpcBackgroundSource;
	/** Emits the current snapshot and subsequent changes. */
	subscribe(listener: (snapshot: RpcBackgroundSnapshot) => void): () => void;
	/** Latches cancellation and wakes a parked boundary without waiting for idle. */
	cancel(): void;
}
