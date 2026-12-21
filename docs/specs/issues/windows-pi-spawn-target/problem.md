# Windows child Pi launches fail with ENOENT or drop Node IPC

## Context

`run-subagent` and `convene-council` launch child `pi` RPC workers through `child_process.spawn("pi", ...)` without a shell. `run-subagent` also requires an inherited Node IPC channel (`stdio: ["pipe", "pipe", "pipe", "ipc"]`) for the `subagents-ready` handshake.

## Observed problem

On Windows shim-based installations (managed and package-manager installs that expose `pi.cmd` / `pi.ps1` shims rather than a directly spawnable `.exe`), `subagent_start` and `convene-council` launches fail immediately with `spawn pi ENOENT` when spawning bare `"pi"` without a shell. Wrapping the launch in `shell: true` or spawning `pi-launcher.js` (`spawnSync(..., { stdio: "inherit" })`) drops the Node IPC channel, causing `run-subagent` to time out waiting for `subagents-ready`.

## Evidence and boundary

In v2.24.1, `pi-package/extensions/run-subagent/invocation-process.ts` (`defaultSpawnProcess`) and `pi-package/extensions/convene-council/runner.ts` (`createRpcParticipantRunnerFactory`) pass bare `"pi"` directly to `child_process.spawn`. Non-Windows installs use an executable entry script (`exec`) that preserves PID and IPC descriptors and are unaffected.

## Desired state

On Windows, both `run-subagent` and `convene-council` spawn child Pi processes directly with the active Pi executable and CLI entrypoint so launches succeed without `ENOENT`, keep Node IPC intact, and work across managed installs, custom `PI_CODING_AGENT_DIR` / `--agent-dir` profiles, package-manager global installs, and standalone compiled binaries.
