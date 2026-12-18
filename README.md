# claude-code (Codex plugin)

Use your local [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI from inside Codex: review local git changes, challenge a design, or bring Claude in to take over a task or help with a specific part. The commands, flags and behavior follow [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) the other way around; the skeleton follows [nousyn/kimi-code-plugin](https://github.com/nousyn/kimi-code-plugin).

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
- `rescue`: `[--background|--wait] [--write] [--model <model>] [--effort low|medium|high|xhigh|max] [--resume|--fresh] <task>`. Control flags go before the task text; the first unrecognised `--word`, or a bare `--`, starts the task text (so `--write` after it is just text). To preserve indentation and trailing newlines, pass the entire task as one argument after `--`. Multiple task arguments are joined with a space. Options that take a value are written with a space (`--scope branch`); `--scope=branch` is an error. `review` accepts only `--json --background --wait --base --scope`. Add `--write` only to authorized repairs or implementation. A writable Rescue uses Claude's `auto` mode. If the CLI rejects the selected permissions, the job fails without retrying with wider access.
- `status [<job-id>] [--wait] [--timeout-ms <ms>] [--all] [--workspace]`, `result [<job-id>]`, `cancel [<job-id>]`.

### Rescue

- **Explicit handoff.** “Use Rescue to fix this parser bug and verify the fix.” Claude receives the original task, performs the work and runs the requested checks. Codex shows Claude’s answer verbatim, including any resume command.
- **Proactive diagnosis.** “The parser still fails after those checks. I need an independent diagnosis.” Codex may give Claude the reproduction, observed failure and relevant files for a read-only investigation. Codex checks the conclusion against the evidence and delivers the result of the original task.

### Review scope and mode

Both reviews save the exact input to `.cc-plugin/jobs/<id>/review-input.txt` before starting Claude. A branch comparison runs from the fork point to the resolved target commit. Job details and results show both full SHAs and the base ref. A working-tree review stores staged and unstaged patches separately, and can contain untracked file contents. Symbolic links contribute only their destinations, and binary files are identified with their line-review limits. If a path, symbolic link destination or textual patch cannot be represented as UTF-8, capture reports an error. On Linux, collecting untracked files requires procfs at `/proc/self/fd`. Details and results show the capture window. During that window, concurrent edits can combine content from different times.

Claude reads the saved input in segments. Supplementary source is only for interpreting those differences. The result labels review coverage as incomplete when some material could not be confirmed from successful reads and reports the missing lines or unknown extent. The workspace retains the input with the job under the same history limits.

When a mode is omitted, both review skills use `review-estimate --json` to resolve the same rules and measure the change without contacting Claude or touching job history. An estimate error or empty target is relayed verbatim and ends the request before any question or launch. If the estimate call yields no usable response, the skills default to background. For a valid nonempty target, they also default to background if its size is unknown or the host cannot ask. Otherwise the host asks once about the known-size target. At most two paths and 200 lines added and deleted in total, with no binary content, are recommended for waiting. Larger changes are recommended for background execution. The launch resolves the target again and uses the previously selected mode even if automatic scope has changed.

## Companion CLI

The skills drive one script, which you can also run yourself from a checkout (use `--json` for machine-readable output):

```bash
node runtime/claude-companion.mjs setup
node runtime/claude-companion.mjs review-estimate --json --scope working-tree
node runtime/claude-companion.mjs review --scope working-tree
node runtime/claude-companion.mjs adversarial-review --wait look hard at error handling
node runtime/claude-companion.mjs rescue --wait explain what this repository does
node runtime/claude-companion.mjs resume-candidate
node runtime/claude-companion.mjs status
node runtime/claude-companion.mjs status --workspace --all
node runtime/claude-companion.mjs result
node runtime/claude-companion.mjs cancel
```

### Background jobs

- “Start a standard review in the background.” This asks only for launch. Codex returns the job ID and the commands for checking progress or fetching the result.
- “Run an adversarial review in the background and give me the findings when it finishes.” Codex starts the review once, waits on the same ID and returns the actual result or error. The same delivery choices apply to explicit Rescue. A wait timeout can be followed by another wait on that ID.

Stopping the wait leaves the job running unless you also ask Codex to cancel it.

## Jobs and state

- Every review and rescue is a job stored under `<workspace root>/.cc-plugin/jobs/<id>/`. The directory ignores itself (`.cc-plugin/.gitignore` contains `*`), so `git status`, reviews and commits never see it. Each worktree has its own.
- Jobs are tagged with `CODEX_THREAD_ID`. By default, lists, latest results, cancellation without an ID, and Rescue resume use the current thread. Without a thread ID the default scope is the workspace.
- Use `status --workspace` to find jobs across threads in the same worktree. It labels the thread or marks a job unmarked. Add `--all` to show all retained finished jobs. `--workspace` applies only to listing. Give an explicit ID to `status`, `result` or `cancel` to address a job from any thread in the same worktree.
- A rescue can be resumed (`--resume`, or the question Codex asks) when its Claude session was established; its result ends with `claude --resume <session-id>`.

### Job records

`status` and `result` may record a terminal state when a process is gone. Creating a task or listing status keeps the 50 most recent terminal jobs without remaining processes. When a task ages out, its saved review input is removed along with the record. Cancellation keeps the record and attempts to stop the job’s whole process group. If processes remain, check `status` and run `cancel <id>` again. This plugin declares no hooks and has no session-end cleanup.

### Untrusted state directory

The state directory is treated as untrusted input, because a checked-out branch can contain its own `.cc-plugin/`. If git tracks anything under `.cc-plugin/`, every command refuses to touch it. The plugin only ever creates untracked records there, so tracked content came from the branch and is not trusted: move `.cc-plugin/` out of the repository to inspect it, or delete it from both the branch and the disk (`git rm -r .cc-plugin`, then remove what is left of the directory), and retry. If git itself cannot answer whether the directory is tracked, the commands stop as well. Symbolic links inside it are never followed: a job whose directory or files are links, or whose `job.json` has malformed fields, is listed by `status` as an invalid record and is never cancelled, cleaned up or resumed. A process group is signalled only if it still belongs to the job: when the group leader's start time can be read and differs from the recorded one, the id was reused and nothing is signalled; when it cannot be read (for example the Codex sandbox forbids `ps`), the group is treated as the job's own.

## Differences from codex-plugin-cc

- No `transfer` (turning a Codex session into a Claude session), no stop-time review gate, no forwarding subagent (Codex plugins cannot ship subagents).
- `rescue --effort` accepts Claude's levels (`low`, `medium`, `high`, `xhigh`, `max`) and `--model` is passed to the CLI unchanged (aliases such as `sonnet`, `opus`, `haiku` work).

## Things to know

- **Read-only tools.** Both reviews and Rescue without `--write` use Claude's `plan` mode with `Read`, `Glob`, and `Grep`, plus `StructuredOutput` for adversarial review. Claude cannot use tools to run commands or tests, edit files, delegate work, or call external tools. Claude should report when those limits prevent verification. A proactive Rescue can be checked by Codex within the original task's permissions.
- **Claude settings.** Read-only runs load user settings and exclude project and local settings and hooks. User-installed global hooks can still run, and the companion writes job records.
- **Cost.** Every review or rescue spends your Claude quota (a small review is roughly $0.2-0.3 in our measurements). Reviews run on request. Codex can enlist Rescue for a blocked repair or investigation, independent diagnosis, a second opinion, alternatives, or implementation with a concrete benefit.
- **Sandbox.** `claude` needs network access and access to its login credentials under `~/.claude`, and Codex's default sandbox blocks both. `setup`, `review`, `adversarial-review`, `rescue` and `cancel` therefore ask for escalated permissions up front (a sandbox cannot send signals to, or even inspect, processes started outside it); `status` and `result` need none. If the escalation is refused, the plugin reports it and never works around it. Inside the sandbox `setup` cannot tell whether you are signed in, and says so instead of reporting "not logged in".

## Development

```bash
npm test
```

Verification notes and the real-CLI measurements are in `docs/verification.md`.
