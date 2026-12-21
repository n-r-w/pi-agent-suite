/** Creates isolated native MCP policy fixtures for real Pi. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
	PolicyCall,
	PolicyRequest,
} from "../fixtures/native-mcp-policy-provider";
import { createPolicyRunner } from "./native-mcp-policy-process";
import { createTempDir } from "./temp-dir";

/** A local native server config with controllable transport behavior. */
export interface PolicyServer {
	exposure?: "direct" | "deferred" | "codemode";
	mode?: "healthy" | "down" | "hung";
	delay?: number;
	enabled?: boolean;
	toolExposure?: Record<string, "hidden">;
}

/** Test-side fixture configuration. */
interface PolicyFixtureOptions {
	servers?: Record<string, PolicyServer>;
	plans?: Record<string, PolicyCall[]>;
	reversed?: boolean;
	childExtension?: boolean;
}

/** Policy profile for an agent file. */
interface DefinitionOptions {
	global?: boolean;
	model?: string;
	body?: string;
}

/** Fixture component paths, independent of user Pi state. */
const repository = resolve(import.meta.dir, "../..");
const cli = join(repository, "node_modules/.bin/pi");
const server = resolve(
	import.meta.dir,
	"../fixtures/native-mcp-policy-stdio.ts",
);
const provider = resolve(
	import.meta.dir,
	"../fixtures/native-mcp-policy-provider.ts",
);
const childModule = resolve(
	import.meta.dir,
	"../fixtures/native-mcp-policy-child.ts",
);

/** Creates the project and exposes Pi commands and observable fixture data. */
export function createPolicyFixture(options: PolicyFixtureOptions = {}) {
	const temp = createTempDir("pi-native-policy-");
	const agent = join(temp.path, "agent");
	const project = join(temp.path, "project");
	const suite = join(agent, "agent-suite");
	const log = join(temp.path, "server.log");
	const plans = (script: Record<string, PolicyCall[]>) =>
		writeJson(join(temp.path, "plans.json"), script);
	mkdirSync(project);
	plans(options.plans ?? {});
	preparePiConfig(temp.path, agent, log, options);
	const runner = createPolicyRunner(cli, extensionArgs(options.reversed), {
		cwd: project,
		env: {
			PATH: Bun.env["PATH"],
			HOME: temp.path,
			USERPROFILE: temp.path,
			PI_SKIP_VERSION_CHECK: "1",
			PI_CODING_AGENT_DIR: agent,
			PI_AGENT_SUITE_DIR: suite,
		},
	});
	return {
		project,
		session: join(temp.path, "session.jsonl"),
		plans,
		define: (
			id: string,
			tools?: string[],
			definition: DefinitionOptions = {},
		) =>
			writeDefinition(
				definition.global
					? join(suite, "agent-selection")
					: join(project, ".pi"),
				id,
				tools,
				definition,
			),
		providerWithoutExtension: () => writeDetachedModel(agent),
		workflow: (id: string, definition: string) =>
			writeFixtureFile(
				join(suite, "workflow", "workflows", `${id}.yaml`),
				definition,
			),
		config: (extension: string, config: unknown) =>
			writeJson(join(suite, extension, "config.json"), config),
		print: runner.print,
		rpc: runner.rpc,
		requests: () =>
			readLines(join(temp.path, "requests.jsonl")).map(
				(line) => JSON.parse(line) as PolicyRequest,
			),
		serverEvents: () => readLines(log),
		invocations: () =>
			readLines(log).filter(
				(event) => event.includes(":call:") || event.includes(":resources/"),
			),
		async close() {
			try {
				await runner.close();
			} finally {
				temp.remove();
			}
		},
	};
}

/** Starts Suite before or after Pi discovery built-ins without using global extensions. */
function extensionArgs(reversed = false): string[] {
	return [
		"--model",
		"native-policy/fake",
		...(reversed ? ["-e", "builtin:codemode", "-e", "builtin:mcp"] : []),
		"-e",
		join(repository, "pi-package"),
	];
}

/** Keeps the model resolvable in workers that disable the provider extension and never prompt. */
function writeDetachedModel(agent: string): void {
	writeJson(join(agent, "models.json"), {
		providers: {
			"native-policy": {
				api: "openai-completions",
				apiKey: "fixture",
				baseUrl: "http://127.0.0.1:1",
				models: [{ id: "fake", name: "Fixture" }],
			},
		},
	});
}

/** Writes the entry shim and local stdio server configuration for all Pi descendants. */
function preparePiConfig(
	root: string,
	agent: string,
	log: string,
	options: PolicyFixtureOptions,
): void {
	const entry = join(root, "extension.ts");
	writeFixtureFile(
		entry,
		[
			`import { registerPolicyProvider } from ${JSON.stringify(provider)};`,
			...(options.childExtension
				? [
						`import { registerPolicyChild } from ${JSON.stringify(childModule)};`,
					]
				: []),
			"export default (pi) => {",
			"  const id = process.env.PI_SUBAGENT_AGENT_ID;",
			`  registerPolicyProvider(pi, ${JSON.stringify(root)}, id ?? (process.env.PI_COUNCIL_TOOL_ALLOWLIST ? "council" : "root"));`,
			...(options.childExtension ? ["  registerPolicyChild(pi, id);"] : []),
			"};",
		].join("\n"),
	);
	writeJson(join(agent, "settings.json"), {
		packages: [],
		extensions: [entry],
		checkForUpdates: false,
	});
	if (options.servers) {
		const entries = Object.entries(options.servers).map(([name, config]) => {
			const {
				mode = "healthy",
				delay = 0,
				exposure = "codemode",
				...rest
			} = config;
			return [
				name,
				{
					...rest,
					exposure,
					command: process.execPath,
					args: [server, name, mode, log, String(delay)],
				},
			];
		});
		writeJson(join(agent, "mcp.json"), {
			mcpServers: Object.fromEntries(entries),
		});
	}
}

/** Writes one file-backed agent and returns its diagnostic path. */
function writeDefinition(
	directory: string,
	id: string,
	tools: string[] | undefined,
	options: DefinitionOptions,
): string {
	const path = join(directory, "agents", `${id}.md`);
	writeFixtureFile(
		path,
		[
			"---",
			`description: ${id}`,
			"type: both",
			...(tools ? [`tools: ${JSON.stringify(tools)}`] : []),
			...(options.model
				? ["model:", `  id: native-policy/${options.model}`]
				: []),
			"---",
			options.body ?? "Fixture agent",
		].join("\n"),
	);
	return path;
}

/** Initializes fixture data and its containing directory together. */
function writeFixtureFile(path: string, contents: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}

/** Writes a JSON configuration in the isolated fixture. */
function writeJson(path: string, contents: unknown): void {
	writeFixtureFile(path, JSON.stringify(contents));
}

/** Returns completed records from an initially absent append-only log. */
function readLines(path: string): string[] {
	return existsSync(path)
		? readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
		: [];
}

/** Creates a model tool call with no implicit arguments. */
export function policyCall(
	name: string,
	args: PolicyCall["arguments"] = {},
): PolicyCall {
	return { name, arguments: args };
}
