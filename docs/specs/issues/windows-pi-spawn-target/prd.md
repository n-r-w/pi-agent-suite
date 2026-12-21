# Windows child Pi spawn target resolution

## Requirements

- FRQ-01: On `win32`, when spawning bare `"pi"`, resolve the active Pi package directory via `@earendil-works/pi-coding-agent`'s `getPackageDir()` and spawn `process.execPath` directly with the validated CLI script declared in `package.json` `bin` (string or `{ pi }` form), without a shell or intermediate launcher.
- FRQ-02: On `win32`, when running from a standalone Bun compiled binary (`process.argv[1]` containing `$bunfs`, `~BUN`, or `%7EBUN`), spawn `process.execPath` directly with the original arguments and no prepended JS script.
- FRQ-03: Preserve the caller's `cwd`, `env`, and `stdio` (including Node IPC for `run-subagent`) across both `run-subagent` and `convene-council` through one shared helper in `pi-package/shared/`.
- FRQ-04: Never rewrite non-Windows launches or commands other than bare `"pi"`.
- FRQ-05: Degrade defensively without throwing when `package.json` is missing/malformed, `bin` is empty, absolute, escapes the package directory, points to a non-file, or `getPackageDir()` fails, falling through to the original `{ command, args }`.

## Critical scenarios

1. A Windows user on a managed install (including with custom `PI_CODING_AGENT_DIR` / `--agent-dir`) or a global package-manager install starts a subagent or council participant: the worker spawns directly via `process.execPath` and Pi's CLI file with IPC and environment intact.
2. A Windows user running a standalone compiled `pi` binary starts a child worker: the child spawns `process.execPath` directly with no JS entrypoint argument.
3. A Linux or macOS user, or any caller passing a command other than `"pi"`, gets the original `{ command, args }` untouched.
