---
name: review
description: Run a read-only Claude Code review of local git changes, only when the user explicitly asks for it
---

Execution details for Codex: [Codex execution](../../harnesses/codex/runtime.md). Read them first.

Run a Claude Code review of the local git changes through the companion.

Core constraints:
- Claude has read and search tools only, with structured output available for adversarial review. It cannot run commands or tests. The companion saves the captured diff before Claude starts and reports coverage it cannot verify. Preserve those limitations in the result as returned.
- Do not fix issues, apply patches, or offer to make changes. Your only job is to run the review and return the output verbatim.
- `review` takes no focus text. For custom focus or an adversarial framing use the `adversarial-review` skill. If the companion refuses focus text, relay that.

Arguments (control flags only): `[--base <ref>] [--scope auto|working-tree|branch] [--background|--wait]`. `--base` takes priority over `--scope`.

## Execution mode

Skip estimation when the user specifies `--background` or `--wait`. Run the corresponding flow directly. Otherwise use the [Review estimates and mode choice](../../harnesses/codex/runtime.md#review-estimates-and-mode-choice) steps with the original range flags.

```bash
node "<plugin-root>/runtime/claude-companion.mjs" review-estimate --json <range-flags>
```

## Foreground flow

```bash
node "<plugin-root>/runtime/claude-companion.mjs" review --json --wait <range-flags>
```

Start the review exactly once and wait on the same execution. Relay any `error` verbatim. Otherwise show `text` verbatim, including empty, failed and cancelled outcomes.

## Background flow

```bash
node "<plugin-root>/runtime/claude-companion.mjs" review --json --background <range-flags>
```

Start the review exactly once. Separate delivery instructions from the review arguments. Follow [Collecting a background result](../../harnesses/codex/runtime.md#collecting-a-background-result) according to whether the user asked for only a launch or for the final result.
