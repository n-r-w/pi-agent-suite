# Terms

- Spawn target: the resolved `{ command, args }` pair passed to `child_process.spawn` for a child Pi worker.
- Active Pi package directory: the directory returned by `getPackageDir()` from `@earendil-works/pi-coding-agent` for the currently running Pi installation.
- Standalone Bun binary: a compiled `pi` executable whose `process.argv[1]` points into Bun's embedded virtual filesystem (`$bunfs`, `~BUN`, or `%7EBUN`).
