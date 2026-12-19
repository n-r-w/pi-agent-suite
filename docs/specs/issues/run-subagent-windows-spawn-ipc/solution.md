# Technical Solution: Spawn subagent workers through the managed CLI entry on Windows

## Problem Statement

See [problem.md](problem.md).

## Proposed Solution

### Spawn target resolution (`extensions/run-subagent/invocation-process.ts`)

- Add `resolveSpawnTarget(command, args)` returning a `SpawnTarget` (`command`, `args`, optional `managedInstallRoot`). It rewrites only when `process.platform === "win32"` and the command is exactly `"pi"`; everything else passes through.
- Add `resolveManagedPiCli()` resolving the managed install from `getAgentDir()`:
  - Read `install/current-version`; reject empty values, `.`, `..`, and anything outside `[0-9A-Za-z._+-]+` so the version can never become a traversal segment.
  - Build `install/releases/<version>/node_modules/@earendil-works/pi-coding-agent/`, read its `package.json` `bin` (string or `{ pi }` object form), and return `{ cliPath, installRoot }` only when the CLI file exists.
  - Return `undefined` for any missing or malformed piece; never throw.
- Resolution order on win32 for `pi`:
  1. Managed CLI entry: spawn `process.execPath` with the resolved `cliPath` first argument, and carry `managedInstallRoot`.
  2. Launcher fallback: spawn `process.execPath` with `<agentDir>/bin/pi-launcher.js` when it exists (no IPC, but avoids ENOENT for layouts the resolver cannot parse).
  3. Original command unchanged.
- `getAgentDir()` is used instead of hard-coded `~/.pi/agent`, so a moved agent directory is honoured and tests can redirect resolution through `PI_CODING_AGENT_DIR`.

### Environment fidelity (`defaultSpawnProcess`)

- When the resolved target carries a `managedInstallRoot`, merge `PI_MANAGED_INSTALL_ROOT` into the child environment, mirroring what `pi-launcher.js` sets for the CLI it runs. Targets without an install root (Unix, launcher fallback, pass-through) keep the caller's environment untouched.

## Testing

Unit tests in `extensions/run-subagent/invocation-process.test.ts`, per the repository rules (isolated fixtures, fakes, no real processes):

- A fixture helper builds a fake managed-install layout under one system temporary directory; `PI_CODING_AGENT_DIR` redirects `getAgentDir()` to it and is restored afterwards.
- Happy path: a complete layout resolves to its CLI entry and install root.
- Defective layouts (missing version file, traversal version, manifest without `bin`, missing CLI script) each resolve to `undefined`.
- Win32 resolution returns `process.execPath` plus the CLI entry with arguments preserved, and exports the install root (platform faked via `configurable` redefinition of `process.platform`, restored in `afterEach`).
- Launcher fallback engages when the managed layout is unusable but the launcher file exists.
- Pass-through: an unresolvable win32 `pi` launch and any non-`pi` command return the original pair unchanged.

## User Action

None. The fix activates automatically with the next release on Windows managed installs.