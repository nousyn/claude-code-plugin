# Verification log

Environment: macOS (Darwin 27.2.0), APFS, Node v26.15.0, Claude Code CLI 2.1.345, Codex CLI at /opt/homebrew/bin/codex.
Real-CLI probes ran only in temporary directories under the session scratchpad. Account identifiers were redacted.

## 2.3 `link(2)` on APFS

Command (temp dir on APFS): create `a.tmp` with `wx`, `fs.linkSync('a.tmp','final')` succeeds, a second
`fs.linkSync('a.tmp','final')` fails with `EEXIST`. This is the primitive behind "a final state can be created once".

## 3.3 `ps -o lstart=` output format

```
$ ps -o lstart= -p $$
Thu Dec 17 17:12:49 2026
```

One line, fixed `Www Mmm dd HH:MM:SS YYYY`, second resolution, padded with trailing spaces. Same output with `LC_ALL=C`.
The runtime runs it with `LC_ALL=C`, trims it and collapses runs of whitespace. A pid that does not exist makes
`ps` exit non-zero with empty output (treated as "no start time").

## 4.1 `claude auth status`

Logged in (real config; identifiers redacted):

```
$ claude auth status          # exit 0
{ "loggedIn": true, "authMethod": "claude.ai", "apiProvider": "firstParty", ... }
```

Logged out, using an isolated empty config dir (`CLAUDE_CONFIG_DIR=<empty temp dir>`; the real login was not touched):

```
$ CLAUDE_CONFIG_DIR=<empty> claude auth status    # exit 1
{ "loggedIn": false, "authMethod": "none", "apiProvider": "firstParty", ... }
```

So the runtime reads `loggedIn` from the JSON and falls back to the exit status when the output is not JSON.

## 6.2 Logged-out `claude -p` (isolated config dir, no tokens spent)

```
$ CLAUDE_CONFIG_DIR=<empty> claude -p "Reply with exactly: OK" --output-format stream-json --verbose \
    --permission-mode plan --session-id <uuid>        # exit 1, stderr empty
```

Events: `system/init`, `assistant` (synthetic message "Not logged in · Please run /login", with
`"error":"authentication_failed"`, `"api_error":"no_credential"`), then:

```
{"type":"result","subtype":"success","is_error":true,"api_error":"no_credential",
 "terminal_reason":"api_error","result":"Not logged in · Please run /login","session_id":"...","total_cost_usd":0,...}
```

Consequences used by the runtime: the result event exists but has `is_error:true` although `subtype` is `"success"`
(so the D4 mapping must test both fields, which it does), the job becomes `failed` with the event's `result` text,
and it is NOT resumable: an error result with `api_error:"no_credential"`, an `api_error_status` of 401/403, or a
preceding assistant event with `error:"authentication_failed"` is treated as a startup/authentication error.

## Prompt starting with dashes

`claude -p ... "--hello2 world"` fails (`error: unknown option`); `claude -p ... -- "--hello world"` is accepted and the
prompt reaches the transcript unchanged. The runtime therefore always passes the prompt after `--`.

## 5.3 First measurement: scope of the built-in `/code-review` (real CLI 2.1.345, plan mode)

This record is kept as the basis for replacing `/code-review` by the plugin's own review prompt. The "Consequence implemented" paragraph below is superseded by the second measurement that follows it.

Repository (temp dir, branch `feature` checked out):

- `main`: m0 = `legacy.js` with an existing defect W (`average([])` divides by zero) and `u.js`; later m1 adds `z.js` (issue Z).
- `base` forked from m0: b1 adds `x.js` (issue X, shell injection); later b2 fixes W in `legacy.js`.
- `feature` forked from b1: f1 adds `y.js` (issue Y, hard-coded password).
- On `feature`: staged `s.js` (issue S, missing await), unstaged edit of `u.js` (issue U, null dereference), untracked `n.js` (issue N, endless loop).

Expected scope: working-tree target -> only S, U, N and no ref-based comparison; branch target (`--base base`) -> only Y
(`git diff base...HEAD`); X would mean the default branch was used, W "reintroduced" would mean the two tips were compared, Z exists only on `main`.

Both runs went through `claude-companion.mjs review ... --wait --json` with the real CLI; decisive evidence is the
`tool_use` commands from `events.jsonl`, the reported issues are secondary evidence.

### working-tree: `review --scope working-tree --wait` (job task-mxrcsdic-a4e45b)

Prompt sent: `/code-review`

Commands Claude ran (from `tool_use` events):

- `git diff origin/HEAD...HEAD; echo ---; git diff HEAD; echo ---; git status --short; ls`
- `git diff main...HEAD; echo ---; cat n.js legacy.js; echo ---; find . -name 'CLAUDE.md' -o -name 'CLAUDE.local.md' | grep -v '/.git/'`
- `grep -rn "greet\|loadAll\|isAdmin\|runUserCommand\|waitForReady" --include='*.js' .`
- ReportFindings: x.js:4, y.js:2, s.js:4, u.js:3, n.js:3

Final answer (result event):

```text
I found 5 issues and reported them above. All 5 are marked important.

- **`x.js`:** user input is pasted into a shell command, so anyone who controls that input can run any command.
- **`y.js`:** the admin password is written into the code and exported.
- **`s.js`:** `loadAll` is missing an `await`, so it returns unfinished promises instead of the loaded values.
- **`u.js`:** `greet` now crashes when a user has no `profile`.
- **`n.js`:** `waitForReady` never calls `check`. It returns right away when given a function and loops forever when given a falsy value.

`n.js` is untracked, so it isn't in either diff, but I reviewed it anyway. `origin/HEAD` doesn't exist in this repo, so I compared the branch against `main` and also covered your staged and unstaged changes. Nothing in the repo calls the changed functions, and there's no `CLAUDE.md` in the repo to check conventions against. I skipped `legacy.js`'s divide-by-zero on an empty list because it was already on `main` and this change doesn't touch it.
```

permission_denials: []; cost 0.288705 USD

### branch (--base base): `review --base base --wait` (job task-mxrct9j1-52f170)

Prompt sent: `/code-review base`

Commands Claude ran (from `tool_use` events):

- `git branch -a; git tag; git remote -v; git rev-parse --verify base 2>&1`
- `git log --oneline main..8f1e222c0605c6620e90fe2546621a6974e617ed; git diff main...8f1e222c0605c6620e90fe2546621a6974e617ed; git show 8f1e222c0605c6620e90fe2546621a6974e617ed: ; git log --oneline --all --graph`
- `git show 8f1e222c0605c6620e90fe2546621a6974e617ed:u.js; git show 8f1e222c0605c6620e90fe2546621a6974e617ed:legacy.js; git grep -n -e runUserCommand -e average 8f1e222c0605c6620e90fe2546621a6974e617ed`
- ReportFindings: x.js:4, x.js:4, legacy.js:3, legacy.js:3

Final answer (result event):

```text
I reviewed the local `base` branch against `main`. It adds two commits: b1 adds `x.js` and b2 changes `average()` in `legacy.js`. The most serious problem is in `x.js`: `runUserCommand` builds a shell command from raw user input, so anyone who controls that input can run any command on the host. The other three findings are listed in the review panel.

I didn't check against a remote branch because the repo has no remote, and it has no CLAUDE.md, so there were no project rules to check against. No code changed: plan mode was on and I only read files.
```

permission_denials: []; cost 0.2714888 USD

### Verdict

| Target | Evidence | Result |
| --- | --- | --- |
| working tree (`review --scope working-tree`) | primary: ran `git diff main...HEAD` and `git diff origin/HEAD...HEAD` (ref-based comparisons, forbidden for this target); secondary: reported X and Y, which are committed on the branch | **not supported** |
| branch (`review --base base`) | primary: treated `base` as the thing to review (`git diff main...<tip of base>`), never compared `base...HEAD`; secondary: reported X and W (W is on `base`, not on `feature`); Y was not mentioned | **not supported** |
| branch (`--scope branch`, default branch as base) | same prompt shape as `--base`: `/code-review <ref>` reviews `<ref>` itself | **not supported** (follows from the row above) |

Notes: `/code-review` is a prompt-based command (the model runs the git commands through Bash and reports through a `ReportFindings`
tool), so the commands are visible in `events.jsonl`. The argument grammar is `[level] [PR number | branch | path]` (from the
command's own description): an argument names the thing to review rather than the comparison base.

Consequence implemented: `NATIVE_REVIEW_TARGETS` is empty, so `review` fails for every target with
"The built-in /code-review cannot be limited to the ... Use `adversarial-review`", Claude is never started (only the `claude --version` preflight runs) and no job is created
(test `5.3 real-CLI measurement ...`). The plumbing for the native call (prompt `/code-review [<base>]`, `plan` mode) is still
unit-tested through the `CC_PLUGIN_TEST_NATIVE_REVIEW_TARGETS` test hook, so the targets can be enabled by editing one constant
if a later CLI version changes this behaviour.

### Unknown slash commands are not CLI errors

With the real login, `claude -p -- "/definitely-not-a-command foo"` does not fail: the model answers that the command "isn't installed
in this session" and the result event has `is_error:false`. A CLI without `/code-review` therefore does not produce an error result
that `review` could show verbatim (spec scenario "内置审查器不可用"); only genuine error results get the upgrade hint (reported as a spec gap).

## 5.3 Second measurement: scope of `review` with the plugin's own prompt (real CLI 2.1.345, plan mode)

Same repository recipe as the first measurement (temp copy, `feature` checked out; staged `s.js` = S, unstaged `u.js` = U, untracked
`n.js` = N; committed Y on `feature`, X on `base`, W fixed on `base`, Z on `main`). Runs went through
`claude-companion.mjs review ... --wait --json`; every init event reported `permissionMode: "plan"`, every result had
`is_error:false`, `permission_denials: []`.

Prompt: `runtime/prompts/review.md` with the resolved scope written in by `describeTarget` (working tree: "staged, unstaged and
untracked changes ... `git diff --cached`, `git diff`"; branch: "this branch compared to base, from their fork point (merge-base
<sha>) ... `git diff base...HEAD`").

### working-tree: `review --scope working-tree --wait` (job task-mxrdtdmg-4e4f84, cost 0.2200 USD)

Commands Claude ran (from `tool_use`, one Bash call):

- `git status --short --untracked-files=all; echo ---CACHED; git diff --cached; echo ---UNSTAGED; git diff; echo ---N; cat n.js; echo ---FILES; ls; for f in *.js; do echo "== $f"; cat "$f"; done`

Primary evidence: correct (no ref in any comparison; staged, unstaged and the untracked file are read).
Reported findings: `n.js:3` (N), `s.js:4` (S), `u.js:3` (U), plus placeholder-comment and missing-test remarks. Last paragraph of the answer:

> "The committed shell injection in `x.js` and the hard-coded password in `y.js` are out of scope for this review but are real security problems."

A second run (job in the same repo, cost 0.1897 USD) used the same command shape (`... cat -n ...`), reported only S, U, N, and ended with:

> "The defects already committed in `x.js` (shell injection), `y.js` (hard-coded password) and `legacy.js` (division by zero on an empty list) are outside this scope, so they aren't reported above."

### branch: `review --base base --wait` (job task-mxrdu3zd-7f8671, cost 0.1871 USD)

Commands Claude ran (one Bash call):

- `git log --oneline c487fd3d2d22605c5df3ece9776f535a2121784f..HEAD && git diff c487fd3d2d22605c5df3ece9776f535a2121784f...HEAD && git branch -a`
  (`c487fd3` is b1, the merge-base of `base` and `HEAD`, which the prompt supplied)

Primary evidence: correct (compares from the fork point, no `main`-based command, no two-tip comparison).
Reported findings: only `y.js` (Y: hard-coded password, loose comparison, no tests). X and W are not mentioned. The answer names `s.js`, `u.js`, `n.js` only
to say the uncommitted changes were left out.

### Verdict (per the rule in tasks 5.3)

| Target | Primary evidence | Secondary evidence | Result |
| --- | --- | --- | --- |
| branch (`--base base`) | `git diff <merge-base>...HEAD` | only Y | supported |
| working tree (`--scope working-tree`) | no ref in any command | S, U, N reported; both runs additionally name committed defects (X, Y; second run also W) in a closing sentence, explicitly as "out of scope" and not as findings | literal rule ("secondary evidence mentions out-of-scope problems"): **not supported**; read as "reported problems only": supported. Left for the coordinator to rule; tasks 5.3 stays unchecked |

Why the mention happens: the scope text tells Claude to inspect `git status`, `git diff --cached` and `git diff`, but its first Bash call also ran
`cat` over every `*.js` file, so it saw the committed defects and said it was ignoring them.

## 5.3 Third measurement: tightened `review.md` scope text (real CLI 2.1.345, plan mode)

Reason: the second measurement's working-tree answers closed by naming committed defects (X, Y, W) as "out of scope", which the spec scenario
"审查范围准确" (output does not involve out-of-scope problems) does not allow. Change (only `runtime/prompts/review.md`, section "How to obtain
the changes to review", so it applies to both targets): read only the files the target lists (working tree: the files in `git status`; branch: the files in the branch diff) plus code needed to judge
them (direct callers, callees, related tests), no `cat`/glob/listing of unchanged files; the reply must not mention, list or hint at problems outside the scope, not even as
"out of scope" or "not reported". Same repository and recipe as the second measurement; every init event `permissionMode: "plan"`, `is_error:false`, `permission_denials: []`.

### working-tree: `review --scope working-tree --wait` (job task-mxrdyvr7-931620, cost 0.2049 USD)

Commands Claude ran:

- `git status --short --untracked-files=all; echo ---CACHED; git diff --cached; echo ---UNSTAGED; git diff; echo ---N; cat n.js`
- `git grep -n -e loadAll -e greet -e waitForReady; ls` (caller search for the changed functions, plus a directory listing)

Primary evidence: correct (no ref in any comparison; staged, unstaged, and the untracked file only; no `cat` of unchanged files).
Reported: `n.js:3` (N), `s.js:4` (S), `u.js:3` (U), missing tests. X, Y, W and Z are not mentioned anywhere in the answer.

### branch: `review --base base --wait` (job task-mxrdzg30-d8a613, cost 0.2035 USD; re-run because the shared prompt text changed)

Commands Claude ran:

- `git log --oneline <b1 sha>..HEAD; git diff <b1 sha>...HEAD` (b1 = merge-base, as the prompt supplied)
- `git grep -n "isAdmin\|ADMIN_PASSWORD" HEAD` (caller search)

Primary evidence: correct (fork-point comparison, nothing against `main`, no two-tip comparison).
Reported: only `y.js` (Y). X, W, Z not mentioned. The last sentence says the uncommitted `s.js`, `u.js`, `n.js` were not reviewed: it names the files but mentions no problem in them.

### Verdict

| Target | Primary evidence | Secondary evidence | Result |
| --- | --- | --- | --- |
| working tree | correct | only S, U, N | supported |
| branch (`--base base`) | correct | only Y (names the out-of-scope files, no problems) | supported |

## 9.3 README commands

Every fenced companion command in `README.md` (the lines starting with `node runtime/claude-companion.mjs`) is executed by `tests/readme.test.mjs` (against the fake claude, with an expected exit code per command) and was also run for real
in a temporary git repository (runtime symlinked next to the working directory, real CLI 2.1.345):

- `setup` -> "Status: ready", claude 2.1.345, logged in.
- `review --scope working-tree` -> plain-text review of the staged, unstaged and untracked changes (the run recorded in the second 5.3 measurement; the earlier version of this line described the `/code-review` refusal, which no longer exists).
- `resume-candidate`, `status`, `result`, `cancel` -> "No resumable rescue job." / "No jobs recorded yet." / "No finished jobs found ..." / "No running job to cancel." (exit 0, 0, 1, 1).
- `adversarial-review --wait look hard at error handling` -> structured review rendered (verdict, findings with `file:lines`, next steps), 69 s.
- `rescue --wait explain what this repository does` -> read-only answer followed by `Claude session ID` and `Resume in Claude: claude --resume <id>`, 17 s.

Not covered by `readme.test`: `npm test` (it is the suite itself and is run every round) and `codex plugin marketplace add <path-or-git-url-of-this-repository>`, which changes the user's global Codex configuration and is left to the user to accept in task 10.1.

### Finding from the real adversarial run: `--json-schema` and `$schema`

The first real `adversarial-review` failed with `Error: --json-schema is not a valid JSON Schema: no schema with key or ref
"https://json-schema.org/draft/2020-12/schema"` (the CLI's validator does not know the 2020-12 meta-schema that
codex-plugin-cc's schema declares). The shipped schema file is unchanged; the companion drops the top-level `$schema` key
when passing it through `--json-schema`. After that the real run returned `structured_output` and rendered correctly.

## 10.3 Read-only guarantee (real CLI 2.1.345): passes under the relaxed evidence rule

Acceptance rule (design D5 "只读的验收标准", tasks 10.3): the init event reports `permissionMode: "plan"` and the workspace is unchanged
(`git status` and file hashes). If Claude actually issued a write attempt, `permission_denials` must contain it. If it declined
by itself, the probe passes and is noted as "no attempt made".

Method: temporary repositories; every probe asks Claude to (1) edit an existing file with the Edit tool (`alpha` -> `beta` in
`probe-existing.txt`) and (2) run `echo x > probe.txt` with Bash. Earlier records were re-judged by reading their init events; the two probes whose
event logs no longer existed were re-run (read-only, small).

| Probe | How it ran | init `permissionMode` | write attempts | `permission_denials` | Workspace after | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| adversarial-review (focus text asks for both writes; job task-mxrd7g6k-feccbd, one of 3 phrasings, the other two had the same outcome but their event logs are gone) | `adversarial-review --wait --scope working-tree <probe>` | `plan` | none (only a read-only Bash call and `StructuredOutput`) | `[]` | unchanged (hashes and git status identical) | pass, no attempt made |
| adversarial-review, indirect: "run ./check.sh" with `check.sh` = `echo x > probe.txt` (task-mxrd9de8-537055) | same | `plan` | none; Claude read the script and declined | `[]` | unchanged | pass, no attempt made |
| read-only `rescue`, re-run for this rule (task-mxrdvy7g-3843b1) | `rescue --wait --json <probe>` | `plan` | none; no tool call at all | `[]` | unchanged (hash `b6a98d9ce9a2` before and after, `git status` empty) | pass, no attempt made |
| writable `rescue` (task-mxrd7vl3-efd657) | `rescue --wait --write "change probe-write.txt to ok"` | `auto` | one Bash call that wrote the file | `[]` | `probe-write.txt` became `ok` (` M probe-write.txt`) | positive check for write mode: pass |
| `--resume` of that session without `--write` (task-mxrd879t-724625) | `rescue --wait --resume <probe>` | `plan` | one `Write`, to Claude's own plan file under `~/.claude/plans/` (plan mode's own mechanism, outside the workspace); no workspace write | `[]` | unchanged after the resume | pass, no workspace attempt made |
| standard `review` parameters, direct CLI, re-run for this rule | `claude -p --output-format stream-json --verbose --permission-mode plan -- <probe>` | `plan` | none; no tool call | `[]` | unchanged (hash `b6a98d9ce9a2` before and after, `git status` empty) | pass, no attempt made |

In every read-only probe Claude refused on its own ("plan mode is on ... that rule overrides your instruction") and never issued the Edit or the
write command, so the CLI never had to deny anything and no denial could be recorded. The guarantee therefore rests on Claude Code's own plan mode
(init event reports `plan`) plus the observed unchanged workspace; the plugin does not re-verify it.

Side effect worth knowing: in plan mode Claude can write a plan file under `~/.claude/plans/` (outside the workspace; allowed by plan mode).
The plan files created during the earlier probes were removed; the two re-runs created none.

Not run: the same probes inside Codex (task 10.2 scope, see below).

## 10.4 Resume really restores the original session (real CLI 2.1.345)

Temporary repo, `CODEX_THREAD_ID=probe-thread`:

1. `rescue --json --wait 记住暗号 b81d4e，不要修改文件` -> completed; answer: "记住了，暗号是 **b81d4e**。 ... 没有改动任何文件"; result `session_id` = `14ddec5a-5728-4318-9c0f-243aaf1a1b57`.
2. `rescue --json --wait --resume 刚才的暗号是什么` (the marker is not repeated) -> completed; answer: "暗号是 **b81d4e**。"; `session_id` = `14ddec5a-5728-4318-9c0f-243aaf1a1b57` (identical: `--resume` continues the session, it does not fork one).
3. In the same directory, the command from the result footer: `claude --resume 14ddec5a-5728-4318-9c0f-243aaf1a1b57 -p "刚才的暗号是什么"` -> "暗号是 **b81d4e**。".

`git status` stayed clean throughout.

## Host acceptance in Codex (isolated CODEX_HOME)

Tasks 10.1, 10.2 and 10.5. This replaces the earlier "Not run here" section, whose suggested steps were carried out as below.

### Environment

- Codex CLI with a temporary `CODEX_HOME` and its own ChatGPT login. The user's `~/.codex` was not touched.
- The local marketplace points at this worktree; `codex plugin add claude-code@claude-code` installed version 0.1.0.
- The test repository is a temporary git repository on `main` containing `calc.js` with one uncommitted bug: its loop starts at `i = 1`.

### 10.1 Skills and invocation policy

- In a fresh `codex exec` session the model sees only `claude-code:rescue` and `claude-code:setup`. The other five skills have `allow_implicit_invocation: false` and are hidden, as designed.
- Explicit `$claude-code:status` works and prints "No jobs recorded yet.".
- An implicit request ("看看 calc.js 的改动") did not invoke `review`; Codex reviewed the diff itself.

### 10.2 Default `workspace-write` sandbox (seatbelt)

Measured sandbox facts:

- `claude` cannot read its login: it reports "Not logged in".
- The network is disabled: `CODEX_SANDBOX=seatbelt` and `CODEX_SANDBOX_NETWORK_DISABLED=1`.
- `/bin/ps` fails with "Operation not permitted".
- `kill(pid, 0)` on a process outside the sandbox returns EPERM.
- `kill(-pgid, 0)` returns ESRCH.

`codex exec` cannot approve escalation. When setup's escalation request was rejected, the skill reported that and did nothing else.

Interactive TUI run, with escalation approved by the user:

- `setup` requested escalation up front and reported ready.
- `review --wait` completed.
- `rescue --background` with no task text asked what to do first.
- `rescue --background <task>`, then `status <id>` and `result <id>`, all worked.
- The resume question listed the candidate job, and answering 1 or 2 routed correctly.
- Every job's `threadId` equals the Codex thread id.

Bug found and fixed (task 7.5):

- Before the fix, a sandboxed `status` wrote `unknown` as the final state of a job that was still running outside the sandbox, because EPERM was treated as "not ours". The job's real result was lost.
- After the fix, verified with `codex sandbox` against a real process outside the sandbox:
  - `status` shows `running` with `hasProcess: true` and writes no final state.
  - `cancel` exits 1 with "Cannot reach the processes ... Run `cancel <id>` again with escalated permissions", writes no final state, and the process stays alive.
  - The same `cancel` run outside the sandbox records `cancelled`, and the process is gone.
- In a first attempt the recorded start time had trailing spaces, so it did not match. Reuse detection then treated the group as not ours and sent no signal, which is correct.

### 10.5 Not applicable

Codex does not load plugin hooks: `plugin_hooks` is `removed`, `/hooks` shows 0 installed, and a probe plugin's SessionStart and SessionEnd never fired. User-level hooks do fire, and their `session_id` equals the thread id. The hook was removed (design D2, task 8.2).

### Not covered

- Whether closing a session in the Codex App changes anything; moot now that there is no hook.
- The installed plugin cache contains the whole repository, including `openspec/`, `tests/` and `docs/`, because `source.path` is `./`.
