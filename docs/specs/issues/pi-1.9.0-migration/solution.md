# Solution: Pi 1.9.0 migration

See [the requirements](prd.md).

Use the existing `pi-update` target to synchronize all Pi dependency declarations and lockfiles. When a Suite prompt exists, project its unwrapped text together with the current `codemode` and `mcp_servers` sections. Keep the existing section-delta calculation so their changes appear at the original system-message positions. When the Suite section disappears, return to the native section state.

Calculate the effective prompt from the same presentation used for outgoing requests. This includes retained discovery sections in custom-compaction budget estimates.

Update the supported-version and system-prompt documentation. Validate with `bun run verify` and isolated Pi 1.9.0 runtime checks of prompt sections and active tools for main and child agents.

## Validation results

The repository Pi CLI reports version 1.9.0. `bun run verify` passed 2,546 tests with one existing skip and no failures; Go tests, strict TypeScript checks, Biome checks, formatting checks, and Go vet passed. After refining the isolated MCP fixture, its integration tests, type checks, and repository checks passed again.

Unit tests cover discovery section retention, updates, removals, restoration of native sections, and effective-prompt accounting. Isolated main and child Pi CLI runs capture the final system section identities and active tools before any provider request. Pi creates the `codemode` section for a fixture tool with codemode exposure and the `mcp_servers` section for a configured server that cannot connect. Both sections survive presentation in both runs. The child exposes only its allowed `codemode` tool.

## Reference

- [Pi 1.9.0 release notes](https://pi.dev/changelog/releases/1.9.0)
