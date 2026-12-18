---
name: rescue
description: Delegate a whole authorized task to Claude Code (blocked repairs, independent diagnosis especially after a failed investigation, or substantial implementation); read-only unless the request authorizes edits
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Hand the whole authorized task, including its required verification, to Claude Code through the companion. There is no forwarding subagent: run the companion yourself.

## When to delegate

- Use `rescue` when the user asks for it, or proactively only for: a repair that is stuck, an independent diagnosis (especially after an investigation without result), or a substantial implementation.
- Do not delegate ordinary requests that you can finish quickly yourself (for example renaming a variable).
- Start rescue exactly once per task. Never launch a second rescue for the same task.

## Task text and flags

- Control flags go before the task text: `[--background|--wait] [--write] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--resume|--fresh]`. From the first word that is not a control flag on, everything is task text, including words such as `--model`. Pass the user's task text unchanged; do not rewrite it or append steps.
- Leave `--model` and `--effort` out unless the user named them. Pass `--effort` only with one of the five values above.
- If there is no task text and no `--resume`, ask what Claude should do and do not start anything. This also applies when only `--fresh` or `--background` was given.

## Write or read-only

Rescue is read-only unless you pass `--write`.

- Add `--write` only when the current request authorizes changes: the user asks to fix or implement something, or you proactively delegate a repair the user already authorized.
- Do not add `--write` when the user asks for read-only work or says not to change code, or when you proactively delegate an independent diagnosis.
- Decide again on every call, including `--resume`: a read-only investigation followed by `rescue --resume apply the fix` needs `--write` on the second call, and `rescue --resume dig deeper` does not.

## Resume or new session

- If the user gave `--resume` or `--fresh`, pass it through and do not ask.
- Otherwise run:

  ```bash
  node "<plugin-root>/runtime/claude-companion.mjs" resume-candidate --json
  ```

  Only when it returns `available: true`, ask once, with the host question tool. The question text must name the candidate: its `id` and its `summary` (the start of that job's task text), for example "Continue Claude session from job <id> (<summary>), or start a new one?". Offer these options:
  - `Continue current Claude session`
  - `Start a new Claude session`

  Put `Continue current Claude session (Recommended)` first when the user's words clearly continue earlier work ("continue", "keep going", "apply that fix"); otherwise put `Start a new Claude session (Recommended)` first.
- If the user chooses to continue, run the task with `--resume-job <id>` using the `id` shown in the question, which is the one that `resume-candidate` returned, followed by the task text. Do not use `--resume` here, because the candidate may have changed while you asked; the companion refuses instead of picking another job. If the user starts a new session, add `--fresh`.
- If `available` is `false`, or there is no question tool, start a new session without asking.

## Foreground and background

- Without `--background`, run in the foreground and wait for the same execution to exit.
- With `--background`, the command returns a job id at once. Give the user the id and tell them to use the plugin's `status` and `result` skills. Do not poll in this turn.

## Proactive delegation

When you delegate on your own (the user did not ask for rescue), always run in the foreground: never use the background mode. Get the result in the same call and hand it over without asking the user to run `status` or `result`.

## Running the companion

Pass control flags and task text as separate tokens, `--json` first:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" rescue --json <arguments>
```

- Wait on the same execution until it exits, then show the `text` field verbatim, with no preface, summary, verification or follow-up. For a resumable job it ends with the Claude session id and a `claude --resume <session-id>` command; keep that.
- If the command fails, report the `error` or `text` it gave and stop. Do not start the task again. For a missing or signed-out CLI, point to the plugin's `setup` skill.
