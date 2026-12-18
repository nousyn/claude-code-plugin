---
name: adversarial-review
description: Run a read-only Claude Code review that challenges the design of local git changes, only when the user explicitly asks for it
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Run an adversarial Claude Code review through the companion. Unlike `review`, it challenges assumptions, trade-offs and failure modes, and returns structured findings with a verdict.

Core constraints:
- This command is review-only. Claude runs in its read-only permission mode.
- Do not fix issues or apply patches. Your only job is to run the review and return the output verbatim.

Arguments: control flags `[--base <ref>] [--scope auto|working-tree|branch] [--background|--wait]`, then optional focus text. Control flags must come before the focus text; everything from the first non-flag word on is focus text, including words that look like flags. Pass the focus text exactly as the user wrote it. `--base` takes priority over `--scope`.

## Execution mode

- With `--background`, do not ask: run the background flow. With `--wait`, do not ask: run the foreground flow.
- Otherwise estimate the size first, for the target the runtime will actually review. Resolve it the way the runtime does:
  - `--base <ref>` wins: a branch review against `<ref>`.
  - `--scope working-tree` or `--scope branch` is taken as given (`branch` compares against the default branch).
  - With `--scope auto` or no scope: if `git status --short --untracked-files=all` shows anything (untracked files count), it is a working-tree review; if it is clean, it is a branch review against the default branch. The default branch is resolved like the runtime: take `<name>` from `git symbolic-ref refs/remotes/origin/HEAD` (strip `refs/remotes/origin/`); if `refs/heads/<name>` exists use `<name>`, otherwise `origin/<name>`. If origin/HEAD is missing, try `main`, `master`, `trunk` in that order, each local branch first and then `origin/<name>`. If none exists the size is unknown.
  - If the target or the default branch cannot be determined, the size is unclear: recommend background.
  - Working-tree review: `git status --short --untracked-files=all`, `git diff --shortstat HEAD` (use `git diff --shortstat --cached` and `git diff --shortstat` in a repository with no commits yet), and `wc -l` on untracked files, whose size `--shortstat` cannot see.
  - Branch review: `git diff --shortstat <base>...HEAD`.
  - Recommend waiting only when the change is clearly tiny (about 1-2 files, no directory-sized change). In every other case, including unclear size, recommend background.
  - If an estimate command fails, or the question cannot be asked, skip the question and use the background flow.
- Then ask exactly once, with the host question tool, with two options, the recommended one first and suffixed `(Recommended)`:
  - `Wait for results`
  - `Run in background`

## Foreground flow

Pass the arguments as separate tokens, `--json` first:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" adversarial-review --json <arguments>
```

Look at the response first:

- An `error` field: relay `error` as is and stop. (A non-zero exit without `error` is a failed or cancelled job: its `text` carries the reason and the next step, so it is shown, not swallowed.)
- Otherwise (including a non-zero exit without `error`, and `status` `empty`, `failed` or `cancelled`): show the `text` field verbatim, with no summary or commentary, and do not fix anything it mentions.

## Background flow

Put `--background` before every other flag and before the focus text:

```bash
node "<plugin-root>/runtime/claude-companion.mjs" adversarial-review --json --background <arguments>
```

Look at the response first:

- An `error` field: relay `error` as is and stop. (A non-zero exit without `error` is a failed or cancelled job: its `text` carries the reason and the next step, so it is shown, not swallowed.)
- `status` is `empty` or `failed` (a non-zero exit without `error`): show the `text` field as is; nothing was started.
- Only when `status` is `running` and an `id` is present: give the user the `id` and say: "Claude adversarial review started in the background. Use the plugin's `status` skill for progress and `result` for the findings." Do not poll in this turn.
