---
name: rescue
description: Hand an authorized task to Claude Code or enlist its help with a blocked repair, root-cause investigation, independent diagnosis, second opinion, alternatives, or implementation with a concrete benefit.
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Run the companion yourself. Treat the request as an explicit handoff when the user selects Rescue or clearly asks Claude to take over this task. A mention of Claude, a question about the plugin, or a request for ordinary code review does not name Rescue as the executor.

## When to delegate

- Proactively use Rescue only for a blocked repair, an investigation that has yet to find the cause, independent diagnosis, a second opinion, implementation alternatives, or substantial implementation where Claude's help has a concrete benefit, such as an independently verifiable module.
- Handle simple requests, ordinary reviews and mechanical edits yourself. Size alone is insufficient. Honor an instruction forbidding delegation or naming a different executor.
- Start rescue exactly once per task. Proactive delegation needs no fixed number of failures or separate confirmation. Follow the resume choice and host approval procedures.

## Task text and flags

- Control flags go before the task text: `[--background|--wait] [--write] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--resume|--fresh]`. From the first word that is not a control flag on, everything is task text, including words such as `--model`. Follow the applicable branch below for the source of the task text.
- Leave `--model` and `--effort` out unless the user named them. Pass `--effort` only with one of the five values above.
- If the task text is missing or whitespace-only and there is no `--resume`, ask what Claude should do and do not start anything. This also applies when only `--fresh` or `--background` was given.

## Write or read-only

Rescue is read-only unless you pass `--write`. Read-only Rescue can read and search, with command execution, editing, delegation and external tools unavailable. If evidence is missing, preserve the limitation in explicit results or verify it yourself within the original task's permissions during proactive delegation.

- Add `--write` only when the user has authorized changes and this assignment requires them.
- Omit `--write` for read-only work, root-cause investigation, independent diagnosis, a second opinion or alternative proposals, even if the larger task authorizes fixes.
- Decide again on every call, including `--resume` and a selected resume candidate: a read-only investigation followed by `rescue --resume apply the fix` needs `--write` on the second call, and `rescue --resume dig deeper` does not.

## Resume or new session

- If the user gave `--resume` or `--fresh`, pass it through and do not ask.
- Otherwise run:

  ```bash
  node "<plugin-root>/runtime/claude-companion.mjs" resume-candidate --json
  ```

  Only when it returns `available: true`, ask once, with the host question tool. The question text must name the candidate: its `id` and its `summary` (the start of that job's task text), for example "Continue Claude session from job <id> (<summary>), or start a new one?". Offer these options with equivalent wording in the user’s language.
  - `Continue current Claude session`
  - `Start a new Claude session`

  Put `Continue current Claude session (Recommended)` first when the user's words clearly continue earlier work ("continue", "keep going", "apply that fix"); otherwise put `Start a new Claude session (Recommended)` first.
- If the user chooses to continue, run the task with `--resume-job <id>` using the `id` shown in the question, which is the one that `resume-candidate` returned, followed by the task text. Do not use `--resume` here, because the candidate may have changed while you asked; the companion refuses instead of picking another job. If the user starts a new session, add `--fresh`.
- If `available` is `false`, or there is no question tool, start a new session without asking.

## Foreground and background

- Without `--background`, run in the foreground and wait on the same execution until it exits.
- For an explicit background handoff, separate delivery instructions from the task text. Follow [Collecting a background result](../../harnesses/codex/runtime.md#collecting-a-background-result) according to whether the user asked for only a launch or for the final result.

## Explicit handoff

Claude handles the whole authorized task and its required verification. Strip only the control parameters and send the user's task text unchanged. Build one argument from the visible original body without adding steps. Before launch, check its indentation and the exact number of trailing line feeds (zero, one, or more) against that body. If the ending is not visible, do not guess or add a newline.

For a foreground run, wait for completion and show the `text` field verbatim, with no preface, summary, verification or follow-up. Keep any Claude session ID and `claude --resume <session-id>` command. On failure, relay the runtime's `error` or `text` and stop. For a missing or signed-out CLI, point to the plugin's `setup` skill.

## Proactive delegation

Always run in the foreground and wait for the same execution. Give Claude only the context needed to do its assignment independently, including the goal, authorized scope, verified facts, relevant files and acceptance conditions where applicable. Keep unverified theories out of independent diagnoses and omit unrelated conversation history.

For implementation, state which files Claude may edit and how to verify the change. Before launch, record existing staged, unstaged and untracked changes. Wait for Claude to finish before editing overlapping files. Compare the actual staged, unstaged and untracked differences afterwards, including files that were already changed and work left by failed tasks.

Stop work on the repair if the changes go beyond scope or attribution is unclear, even if the affected files seem unrelated or local checks pass. Report the affected paths, pre-existing and new differences, and any limits on attribution. Snapshot differences only show what changed during the run. Without independent evidence of who made an edit, tell the user its source is unknown and do not attribute it to Claude. Preserve the changes. Do not rely on them, roll them back, restart Rescue, or report the repair as complete.

Use source, logs, a reproduction or targeted tests to verify the outcome where applicable. A success report is only a claim until the task's acceptance conditions hold. If the scope check is clear and execution fails, is cancelled or leaves an uncertain outcome, report it, check for changes and remaining processes, and continue the authorized work you can complete. Deliver the result of the original task and identify any unresolved items.

## Running the companion

Pass control flags before the task text and put `--json` first:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" rescue --json <flags> -- <task-text>
```
