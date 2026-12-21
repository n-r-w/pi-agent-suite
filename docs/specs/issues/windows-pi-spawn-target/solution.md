# Technical solution: Windows child Pi spawn target resolution

## Problem

[Windows child Pi launches fail with ENOENT or drop Node IPC](problem.md).

## Solution

Add a shared module `pi-package/shared/pi-spawn-target.ts` exporting `resolvePiSpawnTarget` and `spawnPiProcess`, and route both production Pi spawners (`pi-package/extensions/run-subagent/invocation-process.ts` and `pi-package/extensions/convene-council/runner.ts`) through `spawnPiProcess`.

When `platform === "win32"` and `command === "pi"`:

1. If `process.argv[1]` carries Bun's virtual filesystem markers (`$bunfs`, `~BUN`, `%7EBUN`), return `{ command: execPath, args: [...args] }`.
2. Otherwise call `getPackageDir()`, read `package.json` (tolerating a leading UTF-8 BOM to match Pi's manifest reader) `bin` (string or `{ pi }` object), reject empty, absolute, directory, missing, lexically escaping, or outward-symlinked paths, and return `{ command: execPath, args: [cliPath, ...args] }`.
3. On any resolution failure, return `{ command, args }` unchanged without throwing and without falling back to `pi-launcher.js`.

Both callers already inherit parent environment variables (including `PI_MANAGED_INSTALL_ROOT`) into child processes, so no environment rewriting is needed.

## Verification

- `pi-package/shared/pi-spawn-target.test.ts` tests Windows object/string `bin` resolution, standalone Bun binary handling, non-Windows and non-`"pi"` pass-through against valid fixtures, defective package manifests/paths, and `spawnPiProcess` option forwarding using isolated temp directories and injected runtime facts.
- `pi-package/extensions/run-subagent/invocation-process.test.ts` and `pi-package/extensions/convene-council/runner.test.ts` verify that both production launchers delegate through `spawnPiProcess` with their required `stdio` and environment intact.
