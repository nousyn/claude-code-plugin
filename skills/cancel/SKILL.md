---
name: cancel
description: Stop a running Claude Code job, only when the user explicitly asks for it
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Cancel a Claude Code job of this workspace:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" cancel --json <arguments>
```

Argument: an optional `<job-id>`.

- Without an id, the companion cancels the single active job of this session, or fails and asks for an id when several are active.
- It stops the job's whole process group. A job with no final state is recorded as `cancelled` first, then its processes are stopped. If stopping then fails, the command reports an error and `status` shows that processes are still running; relay the error, the user can retry. A job that already has a final state keeps it.
- A job that already has a final state but still has processes can be cancelled too: only the processes are stopped, the state is unchanged.
- Show the `text` field (or the error) verbatim.

Use the user’s language for your own follow-up directions. Preserve the companion’s result or error, commands and IDs verbatim.
