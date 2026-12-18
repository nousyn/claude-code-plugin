# claude-code (Codex plugin)

Use your local [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI from inside Codex: review local git changes, challenge a design, or hand a whole task to Claude. The commands, flags and behavior follow [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) the other way around; the skeleton follows [nousyn/kimi-code-plugin](https://github.com/nousyn/kimi-code-plugin).

Zero dependencies, no build step. The repository root is the plugin root.

## Requirements

- macOS or Linux. Windows is not supported: process management relies on `ps -o lstart=` and POSIX process-group signals
- Node.js 18.18 or newer
- The Claude Code CLI (`claude`), signed in (`claude auth login`)
- Codex with plugin support (root `plugin.json`)

## Install

```bash
codex plugin marketplace add <path-or-git-url-of-this-repository>
```

Then install `claude-code` from that marketplace in Codex.

## Skills

| Skill | Purpose | Codex may call it on its own |
| --- | --- | --- |
| `setup` | check that `claude` is installed and signed in; offers to install it | yes |
| `review` | read-only review of the working tree or branch diff with a plain-text report | no |
| `adversarial-review` | read-only review that challenges the design, with structured findings | no |
| `rescue` | hand a task to Claude (read-only unless the request authorizes edits) | yes |
| `status` | list jobs, or show/wait for one | no |
| `result` | show the result of a finished job | no |
| `cancel` | stop a running job | no |

Arguments, as in codex-plugin-cc:

- `review` and `adversarial-review`: `[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch]`; `adversarial-review` also takes focus text after the flags. `--base` wins over `--scope`.
- `rescue`: `[--background|--wait] [--write] [--model <model>] [--effort low|medium|high|xhigh|max] [--resume|--fresh] <task>`. Control flags go before the task text; the first unrecognised `--word`, or a bare `--`, starts the task text (so `--write` after it is just text). Options that take a value are written with a space (`--scope branch`); `--scope=branch` is an error. `review` accepts only `--json --background --wait --base --scope`. Read-only runs (`review`, `adversarial-review`, `rescue` without `--write`) pass `--setting-sources user`, so the reviewed repository's own Claude settings and hooks are not loaded. Without `--write` Claude runs read-only (permission mode `plan`); with it Claude runs in `auto` mode and can edit files and run commands. If the CLI refuses `auto` the job fails and is not retried in a wider mode.
- `status [<job-id>] [--wait] [--timeout-ms <ms>] [--all]`, `result [<job-id>]`, `cancel [<job-id>]`.

### How `review` picks its scope

`review` sends Claude its own prompt (ported from kimi-code-plugin), with the scope the plugin resolved written into it: for a working-tree target, the staged and unstaged changes and the untracked files, compared with no ref; for a branch target, the base ref and an instruction to compare from the fork point (`git diff <base>...HEAD`). Claude runs in `plan` mode and answers in plain text. Claude's built-in `/code-review` is not used: it could not be limited to the resolved target (measured with Claude Code 2.1.345, `docs/verification.md`, section 5.3, first measurement).

## Companion CLI

The skills drive one script, which you can also run yourself from a checkout (use `--json` for machine-readable output):

```bash
node runtime/claude-companion.mjs setup
node runtime/claude-companion.mjs review --scope working-tree
node runtime/claude-companion.mjs adversarial-review --wait look hard at error handling
node runtime/claude-companion.mjs rescue --wait explain what this repository does
node runtime/claude-companion.mjs resume-candidate
node runtime/claude-companion.mjs status
node runtime/claude-companion.mjs result
node runtime/claude-companion.mjs cancel
```

## Jobs and state

- Every review and rescue is a job stored under `<workspace root>/.cc-plugin/jobs/<id>/`. The directory ignores itself (`.cc-plugin/.gitignore` contains `*`), so `git status`, reviews and commits never see it. Each worktree has its own.
- Jobs are tagged with `CODEX_THREAD_ID`; `status`, `result`, `cancel` and `--resume` only consider the current Codex session, while an explicit job id works for any session of the same workspace.
- Each Claude run has its own process group, so `cancel` stops it together with everything it started. The 50 most recent finished jobs are kept.
- A rescue can be resumed (`--resume`, or the question Codex asks) when its Claude session was established; its result ends with `claude --resume <session-id>`.

### Job records

Job records stay until you `cancel` them or they age out under the retention rule (the 50 most recent finished jobs are kept). Codex does not load plugin hooks, so there is no cleanup when a session ends (same as the Kimi plugin). Use `status` to see leftovers and `cancel <id>` to stop them.

### Untrusted state directory

The state directory is treated as untrusted input, because a checked-out branch can contain its own `.cc-plugin/`. If git tracks anything under `.cc-plugin/`, every command refuses to touch it. The plugin only ever creates untracked records there, so tracked content came from the branch and is not trusted: move `.cc-plugin/` out of the repository to inspect it, or delete it from both the branch and the disk (`git rm -r .cc-plugin`, then remove what is left of the directory), and retry. If git itself cannot answer whether the directory is tracked, the commands stop as well. Symbolic links inside it are never followed: a job whose directory or files are links, or whose `job.json` has malformed fields, is listed by `status` as an invalid record and is never cancelled, cleaned up or resumed. A process group is signalled only if it still belongs to the job: when the group leader's start time can be read and differs from the recorded one, the id was reused and nothing is signalled; when it cannot be read (for example the Codex sandbox forbids `ps`), the group is treated as the job's own.

## Differences from codex-plugin-cc

- No `transfer` (turning a Codex session into a Claude session), no stop-time review gate, no forwarding subagent (Codex plugins cannot ship subagents).
- `rescue --effort` accepts Claude's levels (`low`, `medium`, `high`, `xhigh`, `max`) and `--model` is passed to the CLI unchanged (aliases such as `sonnet`, `opus`, `haiku` work).

## Things to know

- **Nested Claude uses your configuration.** `claude -p` loads your own Claude settings, including your SessionStart hooks and global plugins, so output style may differ. The read-only guarantee covers Claude's own tool calls only; hooks you installed are your code and are not restricted.
- **Cost.** Every review or rescue spends your Claude quota (a small review is roughly $0.2-0.3 in our measurements). Reviews only run when you ask for them; `rescue` may be started proactively by Codex only for stuck repairs, independent diagnosis or substantial implementation.
- **Sandbox.** `claude` needs network access and access to its login credentials under `~/.claude`, and Codex's default sandbox blocks both. `setup`, `review`, `adversarial-review`, `rescue` and `cancel` therefore ask for escalated permissions up front (a sandbox cannot send signals to, or even inspect, processes started outside it); `status` and `result` need none. If the escalation is refused, the plugin reports it and never works around it. Inside the sandbox `setup` cannot tell whether you are signed in, and says so instead of reporting "not logged in".

## Development

```bash
npm test
```

Verification notes and the real-CLI measurements are in `docs/verification.md`.
