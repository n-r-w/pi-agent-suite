# Problem: Pi 1.9.0 migration

## Context

Suite 2.23.3 pins Pi 1.8.0. Pi 1.9.0 moves codemode's tool and namespace discovery into a `codemode` system prompt section. An `mcp_servers` section may still describe servers that have not connected.

## Observed problem

When Suite's custom prompt is active, `PromptComposition.present()` projects only the `agent_suite` section. It drops `codemode` and `mcp_servers` even though their tools may remain active. The model then lacks the discovery information needed to find those tools.

## Desired state

Suite requires Pi 1.9.0 and keeps both discovery sections, including later updates and removals, alongside its own prompt. Main and child agent tool policies remain effective.

## Scope

This migration covers dependency pins, lockfiles, prompt projection and budget accounting, documentation, and isolated validation. It does not publish a release or change the user's managed Pi installation.
