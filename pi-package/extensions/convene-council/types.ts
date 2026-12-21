import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	Tool,
} from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { ProjectContextFile } from "../../shared/project-context-prompt";
import type { ReasoningLevel } from "../../shared/reasoning-levels";
import type { PARTICIPANT_IDS, PARTICIPANT_STATUSES } from "./constants";
import type { CouncilProgressReporter } from "./progress";

export type { ProjectContextFile };
export type Thinking = ReasoningLevel;
export type ParticipantId = (typeof PARTICIPANT_IDS)[number];
export type ParticipantStatus = (typeof PARTICIPANT_STATUSES)[number];

export interface ConveneCouncilDependencies {
	readonly createParticipantRunner?: ParticipantRunnerFactory;
	readonly resolveStartupPlan?: () =>
		| ChildStartupPlan
		| { readonly issue: string };
	readonly env?: NodeJS.ProcessEnv | undefined;
}

/** Reproducible parent extension loading and Pi environment settings. */
export interface ChildStartupPlan {
	/** Parent CLI flags that affect child extension loading. */
	readonly extensionArgs: readonly string[];
	/** Explicit Pi environment settings forwarded to the child. */
	readonly env: Record<string, string>;
}

/** One parent-validated tool ceiling for participant metadata, CLI isolation, and runtime policy. */
export interface ParticipantToolPlan {
	/** Exact usable tool names, including the mandatory read tool. */
	readonly allowedTools: readonly string[];
	/** Pi CLI flags implementing native catalog isolation. */
	readonly args: readonly string[];
}

export interface ParticipantRunner {
	prompt(
		task: string,
		signal: AbortSignal | undefined,
	): Promise<AssistantMessage>;
	dispose(): Promise<void>;
}

/** Creates a runner for one participant's model, session, and tool ceiling. */
export type ParticipantRunnerFactory = (options: {
	/** Identity used in council progress. */
	readonly participantId: ParticipantId;
	/** Selected model and thinking level. */
	readonly runtime: ParticipantRuntime;
	/** File containing the participant's conversation. */
	readonly sessionFile: string;
	/** Directory owned by the participant session. */
	readonly sessionDir: string;
	/** System prompt prepared by the parent. */
	readonly systemPrompt: string;
	/** Council configuration for this run. */
	readonly config: ConveneCouncilConfig;
	/** Reproducible settings shared by participants. */
	readonly startupPlan: ChildStartupPlan;
	/** Exact tool ceiling and its Pi CLI representation. */
	readonly toolPlan: ParticipantToolPlan;
	/** Schemas of the tools permitted by the plan. */
	readonly tools: readonly Tool[];
	/** Parent project and model registry context. */
	readonly ctx: CouncilContext;
	/** Task lifetime. */
	readonly signal: AbortSignal | undefined;
	/** Receives RPC progress and usage events. */
	readonly onSessionEvent?: (event: unknown) => void;
}) => Promise<ParticipantRunner>;

export interface ConveneCouncilParams {
	readonly question: string;
	readonly background?: boolean | undefined;
	readonly wait_seconds?: number | undefined;
}

export interface ParticipantModelConfig {
	readonly id?: string;
	readonly thinking?: Thinking;
}

export interface ParticipantConfig {
	readonly model?: ParticipantModelConfig;
}

export interface ConveneCouncilConfig {
	readonly llm1: ParticipantConfig;
	readonly llm2: ParticipantConfig;
	readonly participantIterationLimit: number;
	readonly finalAnswerParticipant: ParticipantId;
	readonly responseDefectRetries: number;
	readonly tools: readonly string[] | undefined;
}

export interface ParticipantRuntime {
	readonly model: Model<Api>;
	readonly thinking?: Thinking;
}

export interface CouncilRuntime {
	readonly llm1: ParticipantRuntime;
	readonly llm2: ParticipantRuntime;
}

export interface CouncilContext extends ExtensionContext {
	readonly model: Model<Api> | undefined;
}

/** Outcome of waiting for and reading the live native MCP catalog. */
export type CouncilNativeMcpRefreshResult =
	| { readonly status: "settled"; readonly tools: readonly ToolInfo[] }
	| { readonly status: "timed_out"; readonly issue: string }
	| { readonly status: "aborted" };

/** Dependencies and submission-time inputs for one council invocation. */
export interface ExecuteConveneCouncilOptions {
	readonly createParticipantRunner: ParticipantRunnerFactory;
	readonly resolveStartupPlan: () =>
		| ChildStartupPlan
		| { readonly issue: string };
	/** Identity used by progress reporting. */
	readonly toolCallId: string;
	/** Question and dispatch options provided by the caller. */
	readonly params: ConveneCouncilParams;
	/** Task lifetime, independent of the caller after backgrounding. */
	readonly signal: AbortSignal | undefined;
	/** Parent execution context. */
	readonly ctx: CouncilContext;
	/** Parent thinking level at submission. */
	readonly currentThinkingLevel: unknown;
	/** Project context captured at submission. */
	readonly contextFiles: readonly ProjectContextFile[];
	/** Optional shared project knowledge. */
	readonly knowledgeBlock?: string;
	/** Tool catalog captured at submission. */
	readonly availableTools: readonly ToolInfo[];
	/** Waits for and refreshes native MCP tools without replacing local tools. */
	readonly refreshNativeMcpTools?: (
		patterns: readonly string[],
		signal?: AbortSignal,
	) => Promise<CouncilNativeMcpRefreshResult>;
	readonly recordCost: (message: AssistantMessage) => void;
	readonly onUpdate?: (partial: AgentToolResult<unknown>) => void;
}

export interface ParticipantState {
	readonly id: ParticipantId;
	readonly history: readonly Message[];
	readonly runtime: ParticipantRuntime;
	readonly runner: ParticipantRunner;
	readonly reviewedOpponent: boolean;
	readonly latest?: ParticipantOpinion;
}

export type CouncilIssue =
	| {
			readonly kind: "logical";
			readonly message: string;
	  }
	| {
			readonly kind: "tool-error";
			readonly message: string;
			readonly status: "failed" | "aborted";
	  };

export interface ParticipantOpinion {
	readonly opinion: string;
	readonly status?: ParticipantStatus;
}

export interface ParticipantDiscussionResponse extends ParticipantOpinion {
	readonly status: ParticipantStatus;
}

export interface AcceptedParticipantResponse {
	readonly response: ParticipantOpinion;
	readonly assistantMessage: AssistantMessage;
	readonly taskMessage: Message;
}

export interface PlainParticipantRequestOptions {
	readonly participant: ParticipantState;
	readonly task: string;
	readonly config: ConveneCouncilConfig;
	readonly signal: AbortSignal | undefined;
	readonly contextFiles: readonly ProjectContextFile[];
	readonly progress?: CouncilProgressReporter;
}

export type InitialOpinionRequestOptions = PlainParticipantRequestOptions;

export type MissingInformationResponseRequestOptions =
	PlainParticipantRequestOptions;

export interface ParticipantRequestOptions {
	readonly participant: ParticipantState;
	readonly task: string;
	readonly requiredStatus?: ParticipantStatus;
	readonly config: ConveneCouncilConfig;
	readonly signal: AbortSignal | undefined;
	readonly contextFiles: readonly ProjectContextFile[];
	readonly progress?: CouncilProgressReporter;
}

export interface FinalAnswerRequestOptions {
	readonly participant: ParticipantState;
	readonly task: string;
	readonly config: ConveneCouncilConfig;
	readonly signal: AbortSignal | undefined;
	readonly contextFiles: readonly ProjectContextFile[];
	readonly progress?: CouncilProgressReporter;
}
