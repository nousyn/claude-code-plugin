# Codex execution

These instructions apply when Codex is the host. The shared skills define the workflow; this file maps it to the tools of a Codex session. The companion runtime itself knows nothing about Codex.

## Locating and running the companion

- Take the absolute path of the installed `skills/<name>/SKILL.md` that Codex supplied with the invoked skill. The plugin root is two directories above that skill directory, so the companion is `<plugin-root>/runtime/claude-companion.mjs`. Resolve it from the installed skill, not from a remembered checkout or a cache search. Do not rely on a plugin-root environment variable: skill shell commands do not get one.
- Use the **target project as `workdir`**. Prefer an execution API that accepts an array of literal arguments. If the tool only accepts a shell command, quote each argument using that shell's literal quoting rules, including the companion path, flags and values, task and focus. For a POSIX shell, wrap each argument in single quotes after replacing each embedded single quote with `'\''`. This preserves embedded quotes, `$()`, backticks, newlines and trailing newlines. Avoid raw interpolation and double quotes alone. Do not capture the task text with shell command substitution, which strips trailing line feeds.
- Take flag values from the current request and the task from the Rescue skill. Pass its chosen body and any supplied review focus to the companion exactly as written, each as one argument after a bare `--`. The separator ends option parsing. The companion sends nonblank Rescue text unchanged to Claude and trims leading and trailing whitespace when building the review focus. Use actual values in place of example placeholders.
- Always run the companion with `--json`, placed right after the subcommand and before every other flag and any free text (`... rescue --json --wait -- <task text>`). The command prints exactly one JSON object on stdout and nothing on stderr, so it stays parseable even when the tool merges the two streams. Errors are `{ "error": "..." }` with a non-zero exit code. Read the fields you need from the object; its `text` field is the human-readable output. Follow the invoking skill’s delivery instructions for that output.

## Waiting and questions

- Await a foreground command until it exits. If the shell tool returns a session id, keep waiting on that same session (`write_stdin` or its equivalent). Do not confuse the tool's execution session with a Claude job id, and never start the command a second time because it is still running.
- `--background` returns at once with a job id; the runtime detaches Claude itself, so no Codex-side background wrapper is needed.
- When a skill asks you to choose, use the available user-question tool and wait for the answer; elapsed time is not an answer. If no question tool exists in the current mode, use the fallback written in the skill.

## Collecting a background result

- Read the startup response. Only `running` with an `id` and a successful command exit starts collection. For `empty`, `failed`, an error or missing ID, relay the response and stop. If the user only asked to start the job, give the ID and how to check progress and read the result, then stop.
- If the user asked for the result, keep the original ID and run `status --json <id> --wait` with the same companion and workdir. If the shell tool yields a session ID, wait on that handle. If the response is still `running` and `timedOut` is true, wait again on the same ID.
- At a terminal state, use `result --json <id>` and relay `text` verbatim with all warnings and resume instructions. The actual `status` can be `failed`, `cancelled` or `unknown` even if the query exited successfully.
- On a query error or a user request to stop waiting, stop with the original ID and actual outcome or last known state. Stopping the wait does not cancel the job or arrange later delivery. Never restart the job or substitute a different job ID.

## Review estimates and mode choice

- Call `review-estimate --json` with only the supplied `--base` and `--scope` options. It needs no escalation. No focus text goes to the estimate.
- If the companion returns an `error`, relay it verbatim and stop. If `status` is `empty`, show `text` verbatim and stop. Neither case asks a question or starts Claude.
- If the estimate call yields no usable response, default to background. For a valid nonempty target, also default to background if its size is unknown or the host cannot ask.
- For a valid nonempty target of known size when the host can ask, describe the target and estimated number of paths and added and deleted lines, and ask exactly once. Offer `Wait for results` and `Run in background`, with the recommended option first and marked `(Recommended)` using the `recommendedMode` field. Use equivalent translated labels and recommendation markers for the user’s language. Explain that automatic scope can change before launch.
- When launching the review, pass the original range flags, including no range flags when none were supplied. The companion resolves the actual target again. Even if the target or size changed, keep the selected mode. If the new target is empty or invalid, relay the response.

## Interaction language

Use the user’s current language for your explanations, follow-up directions, questions and option labels in Rescue, reviews and job management. Use equivalent translations with the same order and recommendation as the options in the relevant skill. Keep commands, option names, IDs and JSON field names unchanged. Relay any originally requested results or errors verbatim. For example, a Chinese review question can offer “等待结果（推荐）” and “后台运行”, and an English Claude answer remains in English.

## Sandbox and permissions

- `claude` needs network access and read access to its login credentials (under `~/.claude`). Codex's default sandbox blocks both, and it also forbids `ps`.
- Commands that start Claude (`setup`, `review`, `adversarial-review`, `rescue`) request escalated permissions from the start: do not run them in the sandbox first. Tell the user why in one sentence: Claude needs network access and to read its login credentials.
- `cancel` also requests escalated permissions from the start: a sandbox cannot send signals to, or even probe, processes started outside it. If `cancel` reports that it cannot reach the processes, rerun it with escalated permissions.
- `status` and `result` use local job records and need no escalation. Either may record a terminal state when a process is gone, and `status` listing runs retention. Use `status --workspace` to find jobs from other threads in the same worktree. To inspect, read or cancel one of those jobs, use its explicit ID and the corresponding permission rules.
- If the escalation is refused, report that to the user and stop. Do not work around it, and do not retry with different flags.
- If `setup` reports that the sandbox may be hiding the login state, rerun it with elevated permissions before concluding that the user is not signed in.
- Installing the plugin grants no network, credential or filesystem access. `agents/openai.yaml` in each skill only controls whether Codex may invoke the skill on its own.

## Follow-ups

- Refer to this plugin's `setup`, `status`, `result` and `cancel` skills by the exact installed skill mention Codex supplies. Do not invent slash commands.
