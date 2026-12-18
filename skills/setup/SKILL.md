---
name: setup
description: Check that the Claude Code CLI is installed and signed in, and offer to install it when it is missing
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Check whether the local Claude Code CLI is ready:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" setup --json
```

Show the `text` field of the result verbatim.

## When Claude Code is missing

Only when `claude.installed` is `false` and `npm.available` is `true`: ask the user once, with the host question tool, with these options in this order:

1. `Install Claude Code (Recommended)`
2. `Skip for now`

If the question tool is unavailable, if the user skips, or if `npm.available` is `false`, do not install anything: show the check result and the manual install command from `nextSteps`, and stop.

When `claude` is already installed, do not ask about installing.

### If the user chooses Install

Run the install through the companion, then show the new `text`:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" setup --json --install
```

If the install fails the command exits non-zero, but the JSON on stdout still holds the re-checked report plus `installError`; show its `text` and the error, and do not retry on your own.

If `claude` is installed but not signed in, tell the user to run `claude auth login` themselves; never ask for credentials.
