# Codex execution

These instructions apply when Codex is the host. The shared skills define the workflow; this file maps it to the tools of a Codex session. The companion runtime itself knows nothing about Codex.

## Locating and running the companion

- Take the absolute path of the installed `skills/<name>/SKILL.md` that Codex supplied with the invoked skill. The plugin root is two directories above that skill directory, so the companion is `<plugin-root>/runtime/claude-companion.mjs`. Resolve it from the installed skill, not from a remembered checkout or a cache search. Do not rely on a plugin-root environment variable: skill shell commands do not get one.
- Use the shell execution tool (`exec_command` or its equivalent) with the **target project as `workdir`**; never change into the plugin directory. Quote the absolute companion path.
- Take flags and task or focus text from the current user request. There is no argument substitution: keep supplied values and free text exactly as written, never run a placeholder from a skill example, and quote literal arguments safely for the shell, keeping each flag a separate argument.
- Always run the companion with `--json`, placed right after the subcommand and before every other flag and any free text (`... rescue --json --wait <task text>`). The command prints exactly one JSON object on stdout and nothing on stderr, so it stays parseable even when the tool merges the two streams. Errors are `{ "error": "..." }` with a non-zero exit code. Read the fields you need from the object; its `text` field is the human-readable output that the skill tells you to show verbatim.

## Waiting and questions

- Await a foreground command until it exits. If the shell tool returns a session id, keep waiting on that same session (`write_stdin` or its equivalent). Do not confuse the tool's execution session with a Claude job id, and never start the command a second time because it is still running.
- `--background` returns at once with a job id; the runtime detaches Claude itself, so no Codex-side background wrapper is needed.
- When a skill asks you to choose, use the available user-question tool and wait for the answer; elapsed time is not an answer. If no question tool exists in the current mode, use the fallback written in the skill.

## Sandbox and permissions

- `claude` needs network access and read access to its login credentials (under `~/.claude`). Codex's default sandbox blocks both, and it also forbids `ps`.
- Commands that start Claude (`setup`, `review`, `adversarial-review`, `rescue`) request escalated permissions from the start: do not run them in the sandbox first. Tell the user why in one sentence: Claude needs network access and to read its login credentials.
- `cancel` also requests escalated permissions from the start: a sandbox cannot send signals to, or even probe, processes started outside it. If `cancel` reports that it cannot reach the processes, rerun it with escalated permissions.
- `status` and `result` only read local job records; they need no escalation.
- If the escalation is refused, report that to the user and stop. Do not work around it, and do not retry with different flags.
- If `setup` reports that the sandbox may be hiding the login state, rerun it with elevated permissions before concluding that the user is not signed in.
- Installing the plugin grants no network, credential or filesystem access. `agents/openai.yaml` in each skill only controls whether Codex may invoke the skill on its own.

## Follow-ups

- Refer to this plugin's `setup`, `status`, `result` and `cancel` skills by the exact installed skill mention Codex supplies. Do not invent slash commands.
