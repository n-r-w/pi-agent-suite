import type { KeyId } from "@earendil-works/pi-tui";
import {
	readSuiteConfigFile,
	readSuiteConfigFileSync,
} from "../agent-suite-storage.ts";
import type {
	BackgroundDeliverAs,
	BackgroundTasksConfig,
	BackgroundTasksConfigResult,
	BackgroundToolConfig,
	ResolvedToolBackgroundConfig,
} from "./contracts.ts";

/** Suite directory owned by background-tools configuration. */
export const BACKGROUND_TOOLS_EXTENSION_DIR = "background-tools";

/** Default foreground wait threshold in seconds before background transition. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 30;

/** Milliseconds in one second. */
export const MILLISECONDS_PER_SECOND = 1_000;

/** Maximum safe Node/Bun setTimeout delay (32-bit signed integer limit). */
export const MAX_TIMER_MILLISECONDS = 2_147_483_647;

/** Maximum configurable wait timeout in seconds without timer overflow. */
export const MAX_WAIT_TIMEOUT_SECONDS = Math.floor(
	MAX_TIMER_MILLISECONDS / MILLISECONDS_PER_SECOND,
);

const DEFAULT_SHORTCUT: KeyId = "ctrl+b";
/** Default time in seconds before a foreground task shows the shortcut hint. */
const DEFAULT_SHORTCUT_HINT_DELAY_SECONDS = 5;
const ALLOWED_DELIVER_AS = new Set<string>(["followUp", "steer", "nextTurn"]);
const ROOT_CONFIG_KEYS = new Set([
	"enabled",
	"waitTimeoutSeconds",
	"deliverAs",
	"shortcut",
	"shortcutHintDelaySeconds",
	"abortOnEscape",
	"tools",
]);
const TOOL_CONFIG_KEYS = new Set(["enabled", "waitTimeoutSeconds"]);

/** Default configuration applied when config.json is absent. */
export const DEFAULT_BACKGROUND_TASKS_CONFIG: BackgroundTasksConfig = {
	enabled: true,
	waitTimeoutSeconds: DEFAULT_WAIT_TIMEOUT_SECONDS,
	deliverAs: "steer",
	shortcut: DEFAULT_SHORTCUT,
	shortcutHintDelaySeconds: DEFAULT_SHORTCUT_HINT_DELAY_SECONDS,
	abortOnEscape: true,
	tools: {},
};

/** Reads and validates background-tools config.json asynchronously. */
export async function readBackgroundTasksConfig(): Promise<BackgroundTasksConfigResult> {
	const readResult = await readSuiteConfigFile(BACKGROUND_TOOLS_EXTENSION_DIR);
	return interpretSuiteReadResult(readResult);
}

/** Reads and validates background-tools config.json synchronously. */
export function readBackgroundTasksConfigSync(): BackgroundTasksConfigResult {
	const readResult = readSuiteConfigFileSync(BACKGROUND_TOOLS_EXTENSION_DIR);
	return interpretSuiteReadResult(readResult);
}

/** Parses and strictly validates an untrusted config object. */
export function parseBackgroundTasksConfig(
	value: unknown,
): BackgroundTasksConfigResult {
	if (!isRecord(value)) {
		return invalid("config must be a JSON object");
	}
	const unsupportedKey = findUnsupportedKey(value, ROOT_CONFIG_KEYS);
	if (unsupportedKey !== undefined) {
		return invalid(`unsupported config field: ${unsupportedKey}`);
	}
	const scalars = parseRootScalars(value);
	if (scalars.kind === "invalid") {
		return scalars;
	}
	const toolsResult = parseToolsMap(value["tools"]);
	if (toolsResult.kind === "invalid") {
		return toolsResult;
	}
	return {
		kind: "valid",
		config: {
			...scalars.scalars,
			tools: toolsResult.tools,
		},
	};
}

/** Resolves effective background settings for a specific tool name. */
export function resolveToolBackgroundConfig(
	config: BackgroundTasksConfig,
	toolName: string,
): ResolvedToolBackgroundConfig {
	const toolOverride = Object.hasOwn(config.tools, toolName)
		? config.tools[toolName]
		: undefined;
	// Queries return the answer directly unless background delivery is explicitly enabled.
	const enabledByDefault = toolName !== "subagent_query";
	return {
		enabled: config.enabled && (toolOverride?.enabled ?? enabledByDefault),
		waitTimeoutSeconds:
			toolOverride?.waitTimeoutSeconds ?? config.waitTimeoutSeconds,
	};
}

function interpretSuiteReadResult(
	readResult: ReturnType<typeof readSuiteConfigFileSync>,
): BackgroundTasksConfigResult {
	if (readResult.kind === "missing") {
		return { kind: "valid", config: DEFAULT_BACKGROUND_TASKS_CONFIG };
	}
	if (readResult.kind === "read-error") {
		return invalid(`failed to read ${readResult.location.displayPath}`);
	}
	try {
		return parseBackgroundTasksConfig(JSON.parse(readResult.file.content));
	} catch (error) {
		return invalid(`failed to parse config: ${formatError(error)}`);
	}
}

function parseRootScalars(value: Record<string, unknown>):
	| {
			readonly kind: "valid";
			readonly scalars: Omit<BackgroundTasksConfig, "tools">;
	  }
	| { readonly kind: "invalid"; readonly issue: string } {
	const enabled = parseOptionalBoolean(value["enabled"], "enabled", true);
	if (typeof enabled !== "boolean") {
		return enabled;
	}
	const abortOnEscape = parseOptionalBoolean(
		value["abortOnEscape"],
		"abortOnEscape",
		true,
	);
	if (typeof abortOnEscape !== "boolean") {
		return abortOnEscape;
	}
	const waitTimeoutSeconds = parseOptionalTimerSeconds(
		value["waitTimeoutSeconds"],
		"waitTimeoutSeconds",
		DEFAULT_WAIT_TIMEOUT_SECONDS,
	);
	if (typeof waitTimeoutSeconds !== "number") {
		return waitTimeoutSeconds;
	}
	const deliverAs = parseDeliverAs(value["deliverAs"]);
	if (typeof deliverAs !== "string") {
		return deliverAs;
	}
	const shortcut = parseShortcut(value["shortcut"]);
	if (typeof shortcut !== "string") {
		return shortcut;
	}
	const shortcutHintDelaySeconds = parseOptionalTimerSeconds(
		value["shortcutHintDelaySeconds"],
		"shortcutHintDelaySeconds",
		DEFAULT_SHORTCUT_HINT_DELAY_SECONDS,
	);
	if (typeof shortcutHintDelaySeconds !== "number") {
		return shortcutHintDelaySeconds;
	}
	return {
		kind: "valid",
		scalars: {
			enabled,
			waitTimeoutSeconds,
			deliverAs,
			shortcut,
			shortcutHintDelaySeconds,
			abortOnEscape,
		},
	};
}

function parseOptionalBoolean(
	raw: unknown,
	fieldName: string,
	fallback: boolean,
): boolean | { readonly kind: "invalid"; readonly issue: string } {
	if (raw === undefined) {
		return fallback;
	}
	if (typeof raw !== "boolean") {
		return invalid(`${fieldName} must be a boolean`);
	}
	return raw;
}

/** Parses an optional duration in seconds that fits in a timer. */
function parseOptionalTimerSeconds(
	raw: unknown,
	fieldName: string,
	fallback: number,
): number | { readonly kind: "invalid"; readonly issue: string } {
	if (raw === undefined) {
		return fallback;
	}
	if (
		typeof raw !== "number" ||
		!Number.isFinite(raw) ||
		raw < 0 ||
		raw > MAX_WAIT_TIMEOUT_SECONDS
	) {
		return invalid(
			`${fieldName} must be a non-negative finite number no greater than ${MAX_WAIT_TIMEOUT_SECONDS}`,
		);
	}
	return raw;
}

function parseDeliverAs(
	raw: unknown,
): BackgroundDeliverAs | { readonly kind: "invalid"; readonly issue: string } {
	if (raw === undefined) {
		return DEFAULT_BACKGROUND_TASKS_CONFIG.deliverAs;
	}
	if (typeof raw !== "string" || !ALLOWED_DELIVER_AS.has(raw)) {
		return invalid(
			'deliverAs must be one of "followUp", "steer", or "nextTurn"',
		);
	}
	return raw as BackgroundDeliverAs;
}

const MODIFIER_NAMES = ["ctrl", "shift", "alt", "super"] as const;
const SPECIAL_KEY_NAMES = new Set<string>([
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);
const SYMBOL_KEY_CHARS = new Set<string>(
	"`-=[]\\;',./!@#$%^&*()_+~{}|:<>?".split(""),
);

function parseShortcut(
	raw: unknown,
): KeyId | { readonly kind: "invalid"; readonly issue: string } {
	if (raw === undefined) {
		return DEFAULT_SHORTCUT;
	}
	if (typeof raw !== "string" || raw.trim().length === 0) {
		return invalid("shortcut must be a non-empty string");
	}
	const trimmed = raw.trim();
	if (!isValidPiKeyId(trimmed)) {
		return invalid(`shortcut "${trimmed}" is not a recognized KeyId`);
	}
	return trimmed as KeyId;
}

function isValidPiKeyId(candidate: string): boolean {
	let key = candidate.toLowerCase();
	const modifiers = new Set<string>();
	while (true) {
		const modifier = MODIFIER_NAMES.find((name) => key.startsWith(`${name}+`));
		if (modifier === undefined) {
			break;
		}
		if (modifiers.has(modifier)) {
			return false;
		}
		modifiers.add(modifier);
		key = key.slice(modifier.length + 1);
	}
	if (key.length === 0 || (key.includes("+") && key !== "+")) {
		return false;
	}
	if (key === "escape" || key === "esc") {
		return modifiers.size === 0;
	}
	if (SPECIAL_KEY_NAMES.has(key)) {
		return true;
	}
	if (key.length !== 1) {
		return false;
	}
	return (
		(key >= "a" && key <= "z") ||
		(key >= "0" && key <= "9") ||
		SYMBOL_KEY_CHARS.has(key)
	);
}

function parseToolsMap(raw: unknown):
	| {
			readonly kind: "valid";
			readonly tools: Readonly<Record<string, BackgroundToolConfig>>;
	  }
	| { readonly kind: "invalid"; readonly issue: string } {
	if (raw === undefined) {
		return { kind: "valid", tools: {} };
	}
	if (!isRecord(raw)) {
		return invalid("tools must be a JSON object");
	}
	const parsed: Record<string, BackgroundToolConfig> = {};
	for (const [toolName, entry] of Object.entries(raw)) {
		if (toolName.trim().length === 0) {
			return invalid("tools keys must be non-empty strings");
		}
		const toolConfig = parseToolEntry(toolName, entry);
		if (toolConfig.kind === "invalid") {
			return toolConfig;
		}
		Object.defineProperty(parsed, toolName, {
			value: toolConfig.config,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return { kind: "valid", tools: parsed };
}

function parseToolEntry(
	toolName: string,
	raw: unknown,
):
	| { readonly kind: "valid"; readonly config: BackgroundToolConfig }
	| { readonly kind: "invalid"; readonly issue: string } {
	if (!isRecord(raw)) {
		return invalid(`tools.${toolName} must be a JSON object`);
	}
	const unsupportedKey = findUnsupportedKey(raw, TOOL_CONFIG_KEYS);
	if (unsupportedKey !== undefined) {
		return invalid(`unsupported field in tools.${toolName}: ${unsupportedKey}`);
	}
	const enabled =
		raw["enabled"] === undefined
			? undefined
			: parseOptionalBoolean(raw["enabled"], `tools.${toolName}.enabled`, true);
	if (enabled !== undefined && typeof enabled !== "boolean") {
		return enabled;
	}
	const waitTimeoutSeconds =
		raw["waitTimeoutSeconds"] === undefined
			? undefined
			: parseOptionalTimerSeconds(
					raw["waitTimeoutSeconds"],
					`tools.${toolName}.waitTimeoutSeconds`,
					DEFAULT_WAIT_TIMEOUT_SECONDS,
				);
	if (
		waitTimeoutSeconds !== undefined &&
		typeof waitTimeoutSeconds !== "number"
	) {
		return waitTimeoutSeconds;
	}
	return {
		kind: "valid",
		config: {
			...(enabled === undefined ? {} : { enabled }),
			...(waitTimeoutSeconds === undefined ? {} : { waitTimeoutSeconds }),
		},
	};
}

function findUnsupportedKey(
	record: Record<string, unknown>,
	allowedKeys: ReadonlySet<string>,
): string | undefined {
	return Object.keys(record).find((key) => !allowedKeys.has(key));
}

function invalid(issue: string): {
	readonly kind: "invalid";
	readonly issue: string;
} {
	return { kind: "invalid", issue };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
