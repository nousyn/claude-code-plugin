---
name: adversarial-review
description: Run a read-only Claude Code review that challenges the design of local git changes, only when the user explicitly asks for it
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Run an adversarial Claude Code review through the companion. Unlike `review`, it challenges assumptions, trade-offs and failure modes, and returns structured findings with a verdict.

Core constraints:
- Claude has read and search tools only, with structured output available for adversarial review. It cannot run commands or tests. The companion saves the captured diff before Claude starts and reports coverage it cannot verify. Preserve those limitations in the result as returned.
- Do not fix issues or apply patches. Your only job is to run the review and return the output verbatim.

Arguments: control flags `[--base <ref>] [--scope auto|working-tree|branch] [--background|--wait]`, then optional focus text. Control flags must come before the focus text; everything from the first non-flag word on is focus text, including words that look like flags. Pass the focus text exactly as the user wrote it. `--base` takes priority over `--scope`.

## Execution mode

Skip estimation when the user specifies `--background` or `--wait`. Run the corresponding flow directly. Otherwise use the [Review estimates and mode choice](../../harnesses/codex/runtime.md#review-estimates-and-mode-choice) steps with the original range flags.

```bash
node "<plugin-root>/runtime/claude-companion.mjs" review-estimate --json <range-flags>
```

Pass only range flags to `review-estimate`. In either launch command below, append `-- <focus>` only when the user supplied focus text. Pass it exactly as written. Otherwise omit both `--` and the focus argument.

## Foreground flow

```bash
node "<plugin-root>/runtime/claude-companion.mjs" adversarial-review --json --wait <range-flags> -- <focus>
```

Start the review exactly once and wait on the same execution. Relay any `error` verbatim. Otherwise show `text` verbatim, including empty, failed and cancelled outcomes.

## Background flow

```bash
node "<plugin-root>/runtime/claude-companion.mjs" adversarial-review --json --background <range-flags> -- <focus>
```

Start the review exactly once. Separate delivery instructions from the review arguments. Follow [Collecting a background result](../../harnesses/codex/runtime.md#collecting-a-background-result) according to whether the user asked for only a launch or for the final result.
