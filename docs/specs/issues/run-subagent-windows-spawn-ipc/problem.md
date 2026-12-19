# Problem Statement

## Context

The `run-subagent` extension launches each supervised worker by spawning the bare command `"pi"` through `defaultSpawnProcess` in `extensions/run-subagent/invocation-process.ts`, with a dedicated Node IPC channel for the `subagents-ready` handshake. On Windows the installed pi entry points are `pi.cmd` / `pi.ps1`.

## Observed Problem

Two consecutive failures make every subagent launch on Windows unusable:

1. **ENOENT (issue #81).** Since the CVE-2024-27980 hardening, Node refuses to spawn `.cmd`/`.bat` targets without `shell: true`, so `spawn("pi", ...)` fails immediately with `[start_failed] spawn pi ENOENT`. Wrapping in a shell is not an option because it breaks the IPC channel the supervisor relies on.
2. **Missing IPC handshake.** Spawning the managed launcher (`~/.pi/agent/bin/pi-launcher.js`) with the current Node executable avoids ENOENT, but the launcher runs the real CLI via `spawnSync(process.execPath, [cliPath, ...], { stdio: "inherit" })`. `spawnSync` does not forward the IPC channel, so the child sees `process.send === undefined`, never installs the worker runtime bridge, and never emits `subagents-ready`. The supervisor then fails every launch after its 10-second ready timeout with `[start_failed] worker Pi did not establish Node IPC`.

## Affected Audience

Every Windows user of the multi-agent layer: all coordinator/subagent workflows are unusable.

## Evidence

- `pi-package/extensions/run-subagent/invocation-process.ts` spawned the bare `"pi"` command without a shell (upstream 2.24.1).
- A probe extension loaded into the child logs `process.send === undefined` when the child is started through `pi-launcher.js`, and `process.send !== undefined` when `dist/bundle/cli.js` is spawned directly with the same arguments.
- Upstream issue #81 reports failure 1; failure 2 was observed while verifying the workaround suggested there on pi 1.10.0, Node v22.23.4, Windows 11 Pro build 26090.

## Impact

`subagent_start`, `subagent_steer`, and `subagent_query` all fail on Windows before any work happens. The failure mode is also misleading: the second error names IPC rather than the launcher chain that causes it.

## Current State

No released version supports subagents on Windows managed installs.