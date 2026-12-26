import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Repository root, independent of the command's working directory. */
const repository = join(import.meta.dir, "..");

/** Accepts an explicit artifact path or uses a temporary default. */
function outputPath(args: string[]): string {
	if (args.length === 0) {
		return join(tmpdir(), "pi-rpc-coordinator", "rpc-coordinator.mjs");
	}
	if (args.length === 2 && args[0] === "--out" && args[1]) {
		return resolve(args[1]);
	}
	throw new Error("Usage: bun run build:rpc-coordinator [--out <path>]");
}

/** Writes a deterministic ESM bundle with portable license and source metadata. */
async function main(): Promise<void> {
	const path = outputPath(process.argv.slice(2));
	const revision = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: repository,
		encoding: "utf8",
	}).trim();
	const license = (await readFile(join(repository, "LICENSE"), "utf8")).trim();
	const result = await Bun.build({
		entrypoints: [
			join(repository, "pi-package/shared/background-tasks/rpc-coordinator.ts"),
		],
		format: "esm",
		target: "node",
	});
	const [artifact] = result.outputs;
	if (!result.success || !artifact) {
		throw new Error("RPC coordinator bundle was not produced");
	}
	const code = await artifact.text();
	const { exports, imports } = new Bun.Transpiler({ loader: "js" }).scan(code);
	if (imports.length > 0) {
		throw new Error("RPC coordinator bundle has runtime imports");
	}
	await mkdir(dirname(path), { recursive: true });
	await writeFile(
		path,
		`/*\n${license}\n\nSource git revision: ${revision}\nExports: ${exports.sort().join(", ")}\n*/\n${code}`,
	);
}

await main();
