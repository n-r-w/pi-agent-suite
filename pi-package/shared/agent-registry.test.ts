import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createTempDir as createIsolatedTempDir } from "../../test/support/temp-dir";
import { type AgentDefinition, loadAgentDefinitions } from "./agent-registry";
import { AGENT_SUITE_DIR_ENV } from "./agent-suite-storage";

const previousSuiteDir = process.env[AGENT_SUITE_DIR_ENV];
const tempDirs: string[] = [];

afterEach(async () => {
	if (previousSuiteDir === undefined) {
		delete process.env[AGENT_SUITE_DIR_ENV];
	} else {
		process.env[AGENT_SUITE_DIR_ENV] = previousSuiteDir;
	}

	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("agent registry warnings", () => {
	test.each([
		["YAML syntax", 'tools: [read,\n"bash"]', "indented"],
		["unknown field", "typo: true", "typo"],
		["agent type", "type: worker", "type"],
		["description", "description: 17", "description"],
		["model", "model: [bad]", "model"],
		["tools", "tools: [read, read]", "tools"],
		["workflows", "workflows: review", "workflows"],
		["agents", "agents: [Worker, Worker]", "agents"],
	])("warns about %s while keeping valid agents", async (_case, metadata, reason) => {
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			const path = join(globalAgentsDir, "Invalid.md");
			await writeFile(path, `---\n${metadata}\n---\n`);
			await writeAgent(globalAgentsDir, "Valid.md", "main", "Valid");
			const warnings: string[] = [];
			const agents = await loadAgentDefinitions(projectDir, (warning: string) =>
				warnings.push(warning),
			);
			expect(agents.map((agent) => agent.id)).toEqual(["Valid"]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(path);
			expect(warnings[0]).toContain(reason);
		});
	});

	test("warns about unreadable agent files without failing the registry", async () => {
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			const path = join(globalAgentsDir, "Directory.md");
			await mkdir(path);
			await writeAgent(globalAgentsDir, "Valid.md", "main", "Valid");
			const warnings: string[] = [];
			const agents = await loadAgentDefinitions(projectDir, (warning: string) =>
				warnings.push(warning),
			);
			expect(agents.map((agent) => agent.id)).toEqual(["Valid"]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(path);
			expect(warnings[0]).toContain("read");
		});
	});

	test("warns about an unreadable project registry while keeping global agents", async () => {
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			await writeAgent(globalAgentsDir, "Valid.md", "main", "Valid");
			await mkdir(join(projectDir, ".pi"));
			const path = join(projectDir, ".pi", "agents");
			await writeFile(path, "");
			const warnings: string[] = [];
			const agents = await loadAgentDefinitions(projectDir, (warning: string) =>
				warnings.push(warning),
			);
			expect(agents.map((agent) => agent.id)).toEqual(["Valid"]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(path);
		});
	});
});

describe("agent registry project overlay", () => {
	test("merges project agents while preserving exact case variants", async () => {
		// Purpose: one project registry must extend both main-agent selection and Subagents without collapsing distinct agent names.
		// Input and expected output: project main, subagent, and both definitions extend the global set, while builder and Builder remain separate agents.
		// Edge case: exact case-sensitive identity still permits a project file to override an NFC-equivalent global name.
		// Dependencies: this test uses only temporary suite and project directories.
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			await writeAgent(globalAgentsDir, "Builder.md", "main", "Global builder");
			await writeAgent(
				globalAgentsDir,
				"GlobalOnly.md",
				"subagent",
				"Global only",
			);
			const projectAgentsDir = join(projectDir, ".pi", "agents");
			await writeAgent(
				projectAgentsDir,
				"builder.md",
				"main",
				"Project builder",
			);
			await writeAgent(
				projectAgentsDir,
				"ProjectWorker.md",
				"subagent",
				"Project worker",
			);
			await writeAgent(
				projectAgentsDir,
				"ProjectHybrid.md",
				"both",
				"Project hybrid",
			);

			const agents = await loadAgentDefinitions(projectDir);

			expect(findAgent(agents, "Builder")).toMatchObject({
				id: "Builder",
				type: "main",
				prompt: "Global builder",
			});
			expect(findAgent(agents, "builder")).toMatchObject({
				id: "builder",
				type: "main",
				prompt: "Project builder",
			});
			expect(findAgent(agents, "GlobalOnly")?.type).toBe("subagent");
			expect(findAgent(agents, "ProjectWorker")?.type).toBe("subagent");
			expect(findAgent(agents, "ProjectHybrid")?.type).toBe("both");
			expect(agents).toHaveLength(5);
		});
	});

	test("preserves valid workflow policies and rejects padded names", async () => {
		// Purpose: agent frontmatter must preserve valid policy states without admitting names outside the shared single-line contract.
		// Input and expected output: absent, empty, and mixed-case explicit lists remain available, while a padded name invalidates its agent.
		// Edge case: case remains significant while identity values normalize only canonical Unicode composition.
		// Dependencies: this test uses only temporary suite and project directories.
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			await writeFile(
				join(globalAgentsDir, "Unrestricted.md"),
				"---\ntype: main\n---\nUnrestricted",
			);
			await writeFile(
				join(globalAgentsDir, "Empty.md"),
				"---\ntype: main\nworkflows: []\n---\nEmpty",
			);
			await writeFile(
				join(globalAgentsDir, "Explicit.md"),
				"---\ntype: both\nworkflows: [Review, DELIVERY]\n---\nExplicit",
			);
			await writeFile(
				join(globalAgentsDir, "Spaced.md"),
				'---\ntype: main\nworkflows: [" Review"]\n---\nSpaced',
			);

			const agents = await loadAgentDefinitions(projectDir);

			expect(findAgent(agents, "Unrestricted")?.workflows).toBeUndefined();
			expect(findAgent(agents, "Empty")?.workflows).toEqual([]);
			expect(findAgent(agents, "Explicit")?.workflows).toEqual([
				"Review",
				"DELIVERY",
			]);
			expect(findAgent(agents, "Spaced")).toBeUndefined();
		});
	});

	test.each([
		["NFC-equivalent duplicates", "[Café, Café]"],
		["wrong primitive", "review"],
		["empty item", '[Review, ""]'],
		["whitespace item", '[Review, "   "]'],
	])("rejects invalid workflows frontmatter: %s", async (_case, workflows) => {
		// Purpose: malformed workflow policy must make only that agent unavailable.
		// Input and expected output: each invalid workflows value produces no parsed agent.
		// Edge case: duplicate detection normalizes Unicode without folding case while other agent files remain loadable.
		// Dependencies: this test uses only temporary suite and project directories.
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			await writeFile(
				join(globalAgentsDir, "Invalid.md"),
				`---\ntype: main\nworkflows: ${workflows}\n---\nInvalid`,
			);
			await writeAgent(globalAgentsDir, "Valid.md", "main", "Valid");

			const agents = await loadAgentDefinitions(projectDir);

			expect(findAgent(agents, "Invalid")).toBeUndefined();
			expect(findAgent(agents, "Valid")).toBeDefined();
		});
	});

	test("keeps a differently cased global agent beside an invalid project file", async () => {
		// Purpose: a broken project definition must reserve only its exact NFC identity.
		// Input and expected output: malformed local HELPER does not hide distinct global helper, while unrelated agents remain available.
		// Edge case: case-sensitive identity prevents an invalid name variant from suppressing another agent.
		// Dependencies: this test uses only temporary suite and project directories.
		await withRegistryFixture(async ({ globalAgentsDir, projectDir }) => {
			await writeAgent(
				globalAgentsDir,
				"helper.md",
				"subagent",
				"Global helper",
			);
			await writeAgent(globalAgentsDir, "GlobalOnly.md", "main", "Global only");
			const projectAgentsDir = join(projectDir, ".pi", "agents");
			await mkdir(projectAgentsDir, { recursive: true });
			await writeFile(
				join(projectAgentsDir, "HELPER.md"),
				"---\nmodel: [\n---\nBroken helper",
			);
			await writeAgent(
				projectAgentsDir,
				"ProjectOnly.md",
				"both",
				"Project only",
			);

			const agents = await loadAgentDefinitions(projectDir);

			expect(findAgent(agents, "helper")).toBeDefined();
			expect(findAgent(agents, "GlobalOnly")).toBeDefined();
			expect(findAgent(agents, "ProjectOnly")).toBeDefined();
		});
	});
});

describe("agent registry file provenance", () => {
	// Both global storage routes and the project registry report absolute paths.
	test.each([
		"suite",
		"legacy",
	] as const)("resolves relative %s and project roots to absolute paths", async (storage) => {
		// Arrange
		await withProvenanceFixture(async (root, projectDir) => {
			const globalDir = join(
				root,
				storage,
				...(storage === "suite" ? ["agent-selection", "agents"] : ["agents"]),
			);
			const projectAgentsDir = join(projectDir, ".pi", "agents");
			await writeAgent(globalDir, "Global.md", "main", "Global");
			await writeAgent(projectAgentsDir, "Local.md", "subagent", "Local");

			// Act
			const agents = await loadAgentDefinitions(
				relative(process.cwd(), projectDir),
			);

			// Assert
			expect(findAgent(agents, "Global")).toMatchObject({
				id: "Global",
				type: "main",
				filePath: join(globalDir, "Global.md"),
			});
			expect(findAgent(agents, "Local")).toMatchObject({
				id: "Local",
				type: "subagent",
				filePath: join(projectAgentsDir, "Local.md"),
			});
		});
	});

	// The winner's location follows the selected source, not the shared agent ID.
	test("reports winning project paths and non-overlaid global paths", async () => {
		// Arrange
		await withProvenanceFixture(async (root, projectDir) => {
			const globalDir = join(root, "suite", "agent-selection", "agents");
			const projectAgentsDir = join(projectDir, ".pi", "agents");
			await writeAgent(globalDir, "Worker.md", "main", "Global worker");
			await writeAgent(globalDir, "GlobalOnly.md", "main", "Global only");
			await writeAgent(
				projectAgentsDir,
				"Worker.md",
				"subagent",
				"Project worker",
			);

			// Act
			const agents = await loadAgentDefinitions(projectDir);

			// Assert
			expect(findAgent(agents, "Worker")).toMatchObject({
				id: "Worker",
				type: "subagent",
				filePath: join(projectAgentsDir, "Worker.md"),
			});
			expect(findAgent(agents, "GlobalOnly")).toMatchObject({
				id: "GlobalOnly",
				type: "main",
				filePath: join(globalDir, "GlobalOnly.md"),
			});
		});
	});

	// File provenance is attached by the registry, not supplied by an agent file.
	test("rejects filePath as a frontmatter field", async () => {
		// Arrange
		await withProvenanceFixture(async (root, projectDir) => {
			const globalDir = join(root, "suite", "agent-selection", "agents");
			await writeAgent(globalDir, "Valid.md", "main", "Valid");
			await writeFile(
				join(globalDir, "Invalid.md"),
				"---\nfilePath: other.md\n---\n",
			);

			// Act
			const agents = await loadAgentDefinitions(projectDir, () => {});

			// Assert
			expect(agents.map(({ id }) => id)).toEqual(["Valid"]);
		});
	});
});

/** Isolates both global storage routes and the project in one temporary tree. */
async function withProvenanceFixture(
	run: (root: string, projectDir: string) => Promise<void>,
): Promise<void> {
	const fixture = createIsolatedTempDir("agent-registry-provenance-");
	const previous = {
		[AGENT_SUITE_DIR_ENV]: process.env[AGENT_SUITE_DIR_ENV],
		PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
	};
	try {
		const relativeRoot = relative(process.cwd(), fixture.path);
		process.env[AGENT_SUITE_DIR_ENV] = join(relativeRoot, "suite");
		process.env["PI_CODING_AGENT_DIR"] = join(relativeRoot, "legacy");
		await run(fixture.path, join(fixture.path, "project"));
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		fixture.remove();
	}
}

/** Runs one registry test with isolated global and project roots. */
async function withRegistryFixture(
	testBody: (fixture: {
		readonly globalAgentsDir: string;
		readonly projectDir: string;
	}) => Promise<void>,
): Promise<void> {
	const suiteDir = await createTempDir("agent-registry-suite-");
	const projectDir = await createTempDir("agent-registry-project-");
	const globalAgentsDir = join(suiteDir, "agent-selection", "agents");
	await mkdir(globalAgentsDir, { recursive: true });
	process.env[AGENT_SUITE_DIR_ENV] = suiteDir;
	await testBody({ globalAgentsDir, projectDir });
}

/** Creates one tracked temporary directory for isolated filesystem behavior. */
async function createTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Writes one valid agent definition with the requested type and prompt. */
async function writeAgent(
	agentsDir: string,
	fileName: string,
	type: AgentDefinition["type"],
	prompt: string,
): Promise<void> {
	await mkdir(agentsDir, { recursive: true });
	await writeFile(
		join(agentsDir, fileName),
		[
			"---",
			`description: ${JSON.stringify(prompt)}`,
			`type: ${type}`,
			"---",
			prompt,
		].join("\n"),
	);
}

/** Finds one logical agent ID using exact NFC identity. */
function findAgent(
	agents: readonly AgentDefinition[],
	agentId: string,
): AgentDefinition | undefined {
	const matchKey = agentId.normalize("NFC");
	return agents.find((agent) => agent.id.normalize("NFC") === matchKey);
}
