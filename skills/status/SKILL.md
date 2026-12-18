---
name: status
description: Show the Claude Code jobs of this workspace and their state, only when the user explicitly asks for it
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Show Claude Code jobs of the current session in this workspace:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" status --json <arguments>
```

Arguments: `[<job-id>] [--wait] [--timeout-ms <ms>] [--all]`.

- Without a job id it lists running jobs (with recent progress), jobs that finished but still have processes running, the latest finished job and the most recent others; `--all` lists every job.
- With a job id it shows that job; `--wait` blocks until it finishes or the timeout (default 240000 ms) passes and tells you whether it timed out. `--wait` without a job id is an error.
- Entries under "Invalid job records" (or `invalid` in the JSON) are untrusted records that are ignored; they have no actions. Do not try to cancel or read them; tell the user the reason shown.
- Show the `text` field verbatim. If a job is marked "processes still running", tell the user they can stop them with the `cancel` skill.
