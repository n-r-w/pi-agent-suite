import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Revision reported by the fake Git command. */
export const fixtureGitRevision = "0123456789abcdef0123456789abcdef01234567";

/** Installs a fake Git in the caller's temporary directory and returns a child-only environment. */
export function gitRevisionEnvironment(directory: string): NodeJS.ProcessEnv {
	const bin = join(directory, "git-fixture-bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh
if [ "$#" -eq 2 ] && [ "$1" = rev-parse ] && [ "$2" = HEAD ]; then
  printf '%s\\n' '${fixtureGitRevision}'
  exit 0
fi
printf '%s\\n' 'Unexpected Git fixture arguments' >&2
exit 1
`,
		{ mode: 0o755 },
	);
	const path = Bun.env["PATH"];
	return { ...Bun.env, PATH: path ? `${bin}${delimiter}${path}` : bin };
}
