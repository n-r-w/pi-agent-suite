# Terms

- Managed install: the pi installation layout under the agent directory, with `install/current-version`, `install/releases/<version>/node_modules/@earendil-works/pi-coding-agent/`, and `bin/pi-launcher.js`.
- Managed CLI entry: the `bin` script declared by the installed `@earendil-works/pi-coding-agent` package (currently `dist/bundle/cli.js`); running it with a Node executable is equivalent to running `pi`.
- Pi launcher: `bin/pi-launcher.js`, the managed-install shim that resolves the current release and runs the CLI through `spawnSync` with inherited stdio.
- Spawn target: the resolved `{ command, args }` pair used to start one worker child, plus the optional managed install root exported as `PI_MANAGED_INSTALL_ROOT`.
- Ready handshake: the `subagents-ready` IPC message the worker child sends after installing its runtime bridge; the supervisor waits for it with a 10-second deadline.
- Runtime lease: the supervisor-side registration that pairs one worker child process with its IPC channel and owner identity.