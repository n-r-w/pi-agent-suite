import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	getCurrentSystemMessage,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	type DiscoverySectionPolicy,
	filterCodemodeSection,
	filterEmbeddedDiscoveryBlocks,
	filterMcpServersSection,
} from "./discovery-section-filter";

/** Native storage section for the completed package-rendered prompt. */
const PACKAGE_SECTION = "agent_suite";
/** Native storage for a template's decision to omit Pi's model section. */
const OMIT_MODEL_SECTION = "agent_suite_omit_model";
/** Adapters for Pi-native discovery sections retained beside Suite text. */
const DISCOVERY_SECTIONS = {
	codemode: filterCodemodeSection,
	mcp_servers: filterMcpServersSection,
};
/** Cross-extension lookup channel for independently loaded module instances. */
const REQUEST_CHANNEL = "pi-harness:prompt-composition:request";
/** Shared boundary and its extension-runtime lifecycle state. */
interface CompositionHolder {
	composition: PromptComposition;
	stale: boolean;
}
/** Per-extension cache of the shared presentation boundary. */
const compositions = new WeakMap<ExtensionAPI, CompositionHolder>();

/** Live runtime policy used to project discovery and tool declarations. */
export interface PromptToolPolicyView extends DiscoverySectionPolicy {
	/** Whether any read-only restriction is active. */
	readonly isActive: () => boolean;
	/** Whether to filter MCP discovery, defaulting to isActive for existing views. */
	readonly filtersDiscoverySections?: () => boolean;
}

/** Composes rendered package instructions while retaining native history positions. */
export class PromptComposition {
	/** Per-session restrictions supplied by the runtime owner. */
	private toolPolicy: PromptToolPolicyView | undefined;

	/** Updates the live view without taking a snapshot of the current selection. */
	public setToolPolicyView(view: PromptToolPolicyView | undefined): void {
		this.toolPolicy = view;
	}

	/** Installs one outgoing presentation hook for this runtime. */
	public constructor(pi: ExtensionAPI) {
		pi.on("context_with_system", (event) => ({
			messages: this.present(event.messages),
		}));
		pi.on("session_shutdown", () => markPromptCompositionStale(pi));
	}

	/** Returns the text for Suite contributors, leaving the model in its own section. */
	public read(event: BeforeAgentStartEvent): string {
		const options = event.systemPromptOptions;
		const stored = options.sections[PACKAGE_SECTION];
		if (stored !== undefined) {
			return stored.slice(1);
		}
		const model = options.model;
		const discovery = Object.keys(DISCOVERY_SECTIONS).flatMap((name) => {
			const value = options.sections[name];
			return value === undefined ? [] : [{ name, value }];
		});
		// Keep independently projected sections out of opaque Suite text regardless of extension order.
		delete options.model;
		for (const { name } of discovery) {
			delete options.sections[name];
		}
		try {
			return event.systemPrompt;
		} finally {
			if (model !== undefined) {
				options.model = model;
			}
			for (const { name, value } of discovery) {
				options.sections[name] = value;
			}
		}
	}

	/** Records a rendering and, for Suite templates, whether Pi's model section is wanted. */
	public publish(
		event: BeforeAgentStartEvent,
		prompt: string,
		templateIncludesModel?: boolean,
	): void {
		const sections = event.systemPromptOptions.sections;
		// Pi omits empty custom sections, so a storage newline also represents an empty rendering.
		sections[PACKAGE_SECTION] = `\n${prompt}`;
		if (templateIncludesModel === false) {
			sections[OMIT_MODEL_SECTION] = "true";
		} else if (templateIncludesModel === true) {
			delete sections[OMIT_MODEL_SECTION];
		}
	}

	/** Returns the effective rendered prompt used for request-budget estimates. */
	public getEffectivePrompt(ctx: ExtensionContext): string {
		const messages = ctx.sessionManager.buildSessionProjection().messages;
		const current = getCurrentSystemMessage(messages);
		const stored = current?.sections?.[PACKAGE_SECTION];
		const discoveryPolicy = this.getDiscoveryPolicy();
		if (!discoveryPolicy && typeof stored !== "string") {
			return ctx.getSystemPrompt();
		}
		const presented = getCurrentSystemMessage(this.present(messages));
		if (presented) {
			return getSystemMessageText(presented);
		}
		if (typeof stored === "string") {
			return unwrapPromptSection(stored);
		}
		return discoveryPolicy
			? filterEmbeddedDiscoveryBlocks(ctx.getSystemPrompt(), discoveryPolicy)
			: ctx.getSystemPrompt();
	}

	/** Projects recorded prompt changes at their original positions and retains tool deltas. */
	public present(messages: AgentMessage[]): AgentMessage[] {
		const toolPolicy = this.toolPolicy?.isActive()
			? this.toolPolicy
			: undefined;
		const discoveryPolicy = this.getDiscoveryPolicy();
		const nativeSections: Record<string, string> = {};
		let previousPresentedSections: Record<string, string> = {};
		return messages.map((message) => {
			if (message.role !== "system") {
				return message;
			}
			// Compare previous states before advancing raw replay; a native delta alone needs no rewriting.
			const previouslyProjected =
				Object.keys(
					diffPresentedSections(previousPresentedSections, nativeSections),
				).length > 0;
			for (const [name, value] of Object.entries(message.sections ?? {})) {
				if (value === null) {
					delete nativeSections[name];
				} else {
					nativeSections[name] = value;
				}
			}
			const stored = nativeSections[PACKAGE_SECTION];
			if (
				!discoveryPolicy &&
				stored === undefined &&
				!(PACKAGE_SECTION in previousPresentedSections) &&
				!previouslyProjected
			) {
				previousPresentedSections = { ...nativeSections };
				return toolPolicy
					? filterToolDeclarations(message, toolPolicy)
					: message;
			}

			const effective = presentedSections(
				nativeSections,
				stored,
				discoveryPolicy,
			);
			const sections = diffPresentedSections(
				previousPresentedSections,
				effective,
			);
			previousPresentedSections = effective;
			const projected = {
				...message,
				content: stored === undefined ? message.content : "",
				sections,
			};
			return toolPolicy
				? filterToolDeclarations(projected, toolPolicy)
				: projected;
		});
	}

	/** Resolves whether the current view narrows discovery independently of declarations. */
	private getDiscoveryPolicy(): DiscoverySectionPolicy | undefined {
		const view = this.toolPolicy;
		return view && (view.filtersDiscoverySections?.() ?? view.isActive())
			? view
			: undefined;
	}
}

/** Keeps Pi's discovery sections and the allowed model section beside the package prompt. */
function presentedSections(
	nativeSections: Record<string, string>,
	stored: string | undefined,
	policy: DiscoverySectionPolicy | undefined,
): Record<string, string> {
	const effective = stored === undefined ? { ...nativeSections } : {};
	if (stored !== undefined) {
		const prompt = unwrapPromptSection(stored);
		effective[PACKAGE_SECTION] = policy
			? filterEmbeddedDiscoveryBlocks(prompt, policy)
			: prompt;
	}
	for (const [name, filter] of Object.entries(DISCOVERY_SECTIONS)) {
		const value = nativeSections[name];
		if (value === undefined) {
			continue;
		}
		const projected = policy ? filter(value, policy) : value;
		if (projected === undefined) {
			delete effective[name];
		} else {
			effective[name] = projected;
		}
	}
	const model = nativeSections["model"];
	if (model !== undefined && nativeSections[OMIT_MODEL_SECTION] === undefined) {
		effective["model"] = model;
	}
	return effective;
}

/** Projects name-only declaration deltas without replaying or mutating the tool history. */
function filterToolDeclarations(
	message: Extract<AgentMessage, { role: "system" }>,
	policy: PromptToolPolicyView,
): Extract<AgentMessage, { role: "system" }> {
	if (!message.toolsAdded && !message.toolsRemoved) {
		return message;
	}
	const { toolsAdded, toolsRemoved, ...rest } = message;
	const added =
		toolsAdded?.filter(({ name }) => policy.isToolAllowed(name)) ?? [];
	const removed =
		toolsRemoved?.filter(({ name }) => policy.isToolAllowed(name)) ?? [];
	if (
		added.length === (toolsAdded?.length ?? 0) &&
		removed.length === (toolsRemoved?.length ?? 0)
	) {
		return message;
	}
	return {
		...rest,
		...(added.length > 0 ? { toolsAdded: added } : {}),
		...(removed.length > 0 ? { toolsRemoved: removed } : {}),
	};
}

/** Removes pi's section wrapper and the package's empty-rendering storage newline. */
function unwrapPromptSection(stored: string): string {
	return stored.slice(
		`<${PACKAGE_SECTION}>\n\n`.length,
		-`\n</${PACKAGE_SECTION}>`.length,
	);
}

/** Computes replacements and removals between consecutive effective prompt states. */
function diffPresentedSections(
	previous: Record<string, string>,
	current: Record<string, string>,
): Record<string, string | null> {
	const sections: Record<string, string | null> = {};
	for (const name of Object.keys(previous)) {
		if (!(name in current)) {
			sections[name] = null;
		}
	}
	for (const [name, value] of Object.entries(current)) {
		if (previous[name] !== value) {
			sections[name] = value;
		}
	}
	return sections;
}

/** Acquires the shared boundary through pi's synchronous cross-extension event bus. */
export function getPromptComposition(pi: ExtensionAPI): PromptComposition {
	const cached = compositions.get(pi);
	if (cached && !cached.stale) {
		return cached.composition;
	}
	const slot: { holder?: CompositionHolder } = {};
	pi.events?.emit(REQUEST_CHANNEL, slot);
	const holder =
		slot.holder && !slot.holder.stale
			? slot.holder
			: {
					composition: new PromptComposition(pi),
					stale: false,
				};
	if (holder !== slot.holder) {
		pi.events?.on(REQUEST_CHANNEL, (data: unknown) => {
			(data as typeof slot).holder = holder;
		});
	}
	compositions.set(pi, holder);
	return holder.composition;
}

/** Retires the outgoing hook when pi replaces the extension runtime. */
export function markPromptCompositionStale(pi: ExtensionAPI): void {
	const slot: { holder: CompositionHolder | undefined } = {
		holder: compositions.get(pi),
	};
	pi.events?.emit(REQUEST_CHANNEL, slot);
	if (slot.holder) {
		slot.holder.stale = true;
	}
}
