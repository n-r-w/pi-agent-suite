# Idea: Spawn subagent workers through the managed CLI entry on Windows

## Definitions

See [terms.md](terms.md).

## Context and Problem

See [problem.md](problem.md).

## Goal

Make every `subagent_start` on a Windows managed install launch a worker child that completes the ready handshake over IPC, without regressing non-Windows launches or unrelated commands.

## Scenarios

- A Windows user with a standard managed install starts any subagent; the worker boots, sends `subagents-ready`, and accepts prompts.
- A Windows user whose agent directory was moved (`PI_CODING_AGENT_DIR` / `--agent-dir`) so the managed layout cannot be resolved still gets the launcher fallback instead of ENOENT, and diagnostics name the real cause if IPC later fails.
- A non-Windows user launches subagents exactly as before; the resolution code never rewrites their command.
- Any caller spawns a command other than `pi`; the launch target is returned untouched.

## Critical Requirements

1. On win32, a bare `pi` launch resolves to a Node executable plus an absolute script path — never a `.cmd`/`.bat` target and never a shell.
2. The resolved child must receive the IPC channel: the resolution prefers the managed CLI entry spawned directly over the launcher, because the launcher's `spawnSync` chain drops IPC.
3. `PI_MANAGED_INSTALL_ROOT` is exported to the child when the managed install root is known, mirroring what the pi launcher does for the CLI it runs.
4. Resolution is defensive: a missing, malformed, or traversal-style version file, a manifest without `bin`, or a missing CLI script all fall through to the next candidate instead of throwing.
5. Non-win32 platforms and any command other than `pi` pass through byte-for-byte unchanged.
6. Behavior changes are covered by unit tests using isolated temporary fixtures and a faked platform — no real user files, no real spawns.

## Out of Scope

- npm-global (non-managed) installs on Windows, which have neither the launcher nor `install/current-version`; they keep the existing ENOENT behaviour.
- Changing the ready timeout, lease protocol, or any supervisor logic.