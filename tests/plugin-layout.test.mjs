import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

test('manifests parse and legacy manifests are absent', () => {
  const plugin = readJson('plugin.json');
  assert.equal(plugin.name, 'claude-code');
  assert.match(plugin.$schema, /agent-plugins\.org/);
  assert.ok(plugin.extensions['com.openai'].interface.displayName);
  const market = readJson('.agents/plugins/marketplace.json');
  assert.equal(market.plugins[0].source.path, './');
  assert.equal(path.resolve(root, market.plugins[0].source.path), root);
  assert.equal(fs.existsSync(path.join(root, '.codex-plugin')), false);
  assert.equal(fs.existsSync(path.join(root, '.claude-plugin')), false);
});

test('the plugin declares no hooks: no hooks/ directory, no hook script, no manifest entry', () => {
  assert.equal(fs.existsSync(path.join(root, 'hooks')), false);
  assert.equal(fs.existsSync(path.join(root, 'runtime/session-end-hook.mjs')), false);
  assert.equal('hooks' in readJson('plugin.json'), false);
});

// --- skills, harness link, invocation policy ---------------------------------------

import os from 'node:os';
import { spawnSync } from 'node:child_process';

const skillNames = ['adversarial-review', 'cancel', 'rescue', 'result', 'review', 'setup', 'status'];
const explicitOnly = new Set(['review', 'adversarial-review', 'status', 'result', 'cancel']);
const skill = (name) => fs.readFileSync(path.join(root, 'skills', name, 'SKILL.md'), 'utf8');
// the text of a `## heading` section (up to the next heading of the same or higher level)
function section(text, heading) {
  const lines = text.split('\n');
  const level = heading.match(/^#+/)[0].length;
  const start = lines.findIndex((l) => l.trim() === heading);
  assert.ok(start >= 0, `heading ${heading} exists`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('exactly the seven skills exist, each with frontmatter and a link to the Codex harness', () => {
  assert.deepEqual(fs.readdirSync(path.join(root, 'skills')).sort(), skillNames);
  for (const name of skillNames) {
    const text = skill(name);
    const header = text.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(header, `${name}: YAML frontmatter`);
    assert.match(header[1], new RegExp(`^name: ${name}$`, 'm'));
    assert.match(header[1], /^description: .+/m);
    const link = text.match(/\]\((\.\.\/\.\.\/harnesses\/codex\/runtime\.md)\)/);
    assert.ok(link, `${name}: links to the harness`);
    assert.ok(fs.existsSync(path.resolve(root, 'skills', name, link[1])), `${name}: harness link resolves`);
  }
  assert.ok(fs.existsSync(path.join(root, 'harnesses/codex/runtime.md')));
  assert.deepEqual(fs.readdirSync(path.join(root, 'harnesses')), ['codex'], 'only the Codex harness');
});

test('agents/openai.yaml sets the implicit invocation policy per skill', () => {
  for (const name of skillNames) {
    const policy = fs.readFileSync(path.join(root, 'skills', name, 'agents/openai.yaml'), 'utf8');
    assert.match(policy, new RegExp(`^  allow_implicit_invocation: ${!explicitOnly.has(name)}$`, 'm'), name);
  }
});

test('markdown links in skills, harnesses and docs resolve inside the repository', () => {
  const check = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) check(file);
      else if (entry.name.endsWith('.md')) {
        for (const [, link] of fs.readFileSync(file, 'utf8').matchAll(/\]\(([^)]+)\)/g)) {
          if (/^https?:/.test(link) || link.startsWith('#')) continue;
          const target = path.resolve(path.dirname(file), link.split('#')[0]);
          assert.ok(target.startsWith(root + path.sep), `${file}: ${link} leaves the plugin`);
          assert.ok(fs.existsSync(target), `${file}: missing ${link}`);
        }
      }
    }
  };
  check(path.join(root, 'skills'));
  check(path.join(root, 'harnesses'));
});

test('4.3 setup skill: --install appears only in the "user chooses Install" branch', () => {
  const text = skill('setup');
  const branch = section(text, '### If the user chooses Install');
  assert.match(branch, /--install/);
  assert.equal(text.split('--install').length - 1, branch.split('--install').length - 1, 'no --install outside that branch');
  assert.match(text, /Install Claude Code \(Recommended\)/);
  assert.match(text, /Skip for now/);
  assert.match(text, /`npm\.available` is `false`/);
});

test('5.5 review skills: size estimate, one question, background default, verbatim output, no fixing', () => {
  for (const name of ['review', 'adversarial-review']) {
    const text = skill(name);
    const execution = section(text, '## Execution mode');
    assert.match(execution, /Skip estimation when the user specifies/);
    assert.match(execution, /review-estimate --json/);
    assert.match(execution, /original range flags/);
    assert.match(execution, /Review estimates and mode choice/);
    assert.doesNotMatch(execution, /git diff|git status|wc -l/);
    assert.match(text, /same execution/);
    assert.match(text, /Start the review exactly once/);
    assert.match(text, /Collecting a background result/);
    assert.match(text, /verbatim/, name);
    assert.match(text, /do not fix|Do not fix/, name);
    assert.match(text, /--json/, name);
  }
  assert.match(skill('adversarial-review'), /Control flags must come before the focus text/);
});

test('both review skills share the harness estimate, recommendation and mode choice', () => {
  const harness = fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8');
  const mode = section(harness, '## Review estimates and mode choice');
  const stop = /`error`, relay it verbatim and stop.*`empty`, show `text` verbatim and stop.*Neither case asks a question or starts Claude/.exec(mode);
  const fallback = /no usable response, default to background.*valid nonempty target.*size is unknown or the host cannot ask/.exec(mode);
  const choice = /valid nonempty target of known size when the host can ask.*ask exactly once/.exec(mode);
  assert.ok(stop && fallback && choice);
  assert.ok(stop.index < fallback.index && fallback.index < choice.index);
  assert.match(mode, /recommended option first/);
  assert.match(mode, /`Wait for results`.*`Run in background`/s);
  assert.match(mode, /automatic scope can change/);
  assert.match(mode, /keep the selected mode/);
});

test('each launch path shares a single background collection procedure', () => {
  for (const name of ['review', 'adversarial-review', 'rescue']) {
    assert.match(skill(name), /Collecting a background result/);
  }
  const rescue = section(skill('rescue'), '## Foreground and background');
  assert.match(rescue, /same execution/);
  assert.match(rescue, /separate delivery instructions from the task text/);
  const harness = fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8');
  const flow = section(harness, '## Collecting a background result');
  assert.match(flow, /running.*id/);
  assert.match(flow, /empty.*failed/);
  assert.match(flow, /only asked to start/);
  assert.match(flow, /status --json <id> --wait/);
  assert.match(flow, /timedOut.*same ID/);
  assert.match(flow, /result --json <id>/);
  assert.match(flow, /failed.*cancelled.*unknown/);
  assert.match(flow, /stop waiting/);
  assert.match(flow, /never restart.*substitute a different/i);
});

test('host interaction follows the user’s language while preserving original results and commands', () => {
  const harness = fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8');
  const language = section(harness, '## Interaction language');
  assert.match(language, /user’s current language/);
  assert.match(language, /same order and recommendation/);
  assert.match(language, /commands, option names, IDs and JSON field names unchanged/);
  assert.match(language, /English Claude answer remains in English/);
  assert.match(language, /等待结果.*后台运行/s);
  assert.match(section(skill('rescue'), '## Resume or new session'), /等义|equivalent wording/i);
  assert.match(section(harness, '## Review estimates and mode choice'), /translated/);
});

test('6.4 rescue skill: write rule, empty task, resume question, delivery, proactive delegation', () => {
  const text = skill('rescue');
  assert.match(text, /Add `--write` only when the user has authorized changes and this assignment requires them/);
  assert.match(text, /Decide again on every call, including `--resume`/);
  assert.match(text, /ask what Claude should do and do not start anything/);
  assert.match(text, /only `--fresh` or `--background` was given/);
  assert.match(text, /Only when it returns `available: true`, ask once/);
  assert.match(text, /Continue current Claude session \(Recommended\)/);
  assert.match(text, /--resume-job <id>/);
  const proactive = section(text, '## Proactive delegation');
  assert.doesNotMatch(proactive, /--background/);
  assert.match(proactive, /always run in the foreground/i);
  assert.match(proactive, /only the context needed/);
  assert.match(proactive, /Keep unverified theories out/);
  assert.match(proactive, /verify the outcome/);
  assert.match(proactive, /staged, unstaged and untracked/);
  assert.match(proactive, /Stop work on the repair if the changes go beyond scope or attribution is unclear/);
  assert.match(proactive, /even if the affected files seem unrelated or local checks pass/);
  assert.match(proactive, /affected paths, pre-existing and new differences, and any limits on attribution/);
  assert.match(proactive, /Snapshot differences only show what changed during the run\. Without independent evidence of who made an edit, tell the user its source is unknown and do not attribute it to Claude/);
  assert.match(proactive, /preserve the changes/i);
  assert.match(proactive, /Do not rely on them, roll them back, restart Rescue, or report the repair as complete[\s\S]*If the scope check is clear and execution fails/);
  const explicit = section(text, '## Explicit handoff');
  assert.match(explicit, /task text unchanged/);
  assert.match(explicit, /one argument from the visible original body/);
  assert.match(explicit, /indentation and the exact number of trailing line feeds \(zero, one, or more\)/);
  assert.match(explicit, /do not guess or add a newline/);
  assert.match(explicit, /show the `text` field verbatim/);
  assert.match(explicit, /no preface, summary, verification or follow-up/);
  assert.match(text, /Start rescue exactly once per task/);
  // the output-stream capture machinery and job-file peeking are gone
  for (const gone of [/<<'/, /--input-type/, /jobs\.json/, /events\.jsonl/, /final\.json/, /\.cc-plugin/, /stderr\.log/]) {
    assert.doesNotMatch(text, gone, `rescue skill must not mention ${gone}`);
  }
});

test('7.4 status, result and cancel skills call the companion with --json and show text', () => {
  for (const name of ['status', 'result', 'cancel']) {
    const text = skill(name);
    assert.match(text, new RegExp(`claude-companion\\.mjs" ${name} --json`), name);
    assert.match(text, /`text` field/, name);
  }
});

test('status documents workspace discovery without changing the scope of other commands', () => {
  const text = skill('status');
  assert.match(text, /`--workspace` lists jobs across threads/);
  assert.match(text, /same workspace/);
  assert.match(text, /only a list option/);
  assert.match(text, /lookup may record a terminal state/);
});

test('plugin root is derived from the skill; skills only mention commands the companion implements', () => {
  const companion = fs.readFileSync(path.join(root, 'runtime/claude-companion.mjs'), 'utf8');
  for (const name of skillNames) {
    for (const [, cmd] of skill(name).matchAll(/claude-companion\.mjs" ([a-z-]+)/g)) {
      assert.ok(new RegExp(`['"]?${cmd}['"]?:`).test(companion) || cmd === 'worker', `${name}: unknown subcommand ${cmd}`);
    }
  }
  assert.match(fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8'), /two directories above that skill directory/);
});

test('9.4 the Codex harness states the sandbox rules: escalate Claude-starting commands up front, none for status/result/cancel', () => {
  const md = fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8');
  const section = md.slice(md.indexOf('## Sandbox and permissions'), md.indexOf('## Follow-ups'));
  assert.match(section, /`setup`, `review`, `adversarial-review`, `rescue`\) request escalated permissions from the start/);
  assert.match(section, /network access and to read its login credentials/);
  assert.match(section, /`cancel` also requests escalated permissions from the start[^\n]*cannot send signals/);
  assert.match(section, /`status` and `result`[^\n]*no escalation/);
  assert.match(section, /refused, report that to the user[^\n]*Do not work around it/);
});

test('9.1 harness covers workdir, waiting, questions, --json and sandbox', () => {
  const text = fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8');
  assert.match(text, /task from the Rescue skill/);
  assert.match(text, /supplied review focus to the companion exactly as written/);
  assert.match(text, /sends nonblank Rescue text unchanged to Claude/);
  assert.match(text, /trims leading and trailing whitespace when building the review focus/);
  assert.match(text, /one argument after a bare `--`/);
  for (const re of [/target project as `workdir`/, /two directories above/, /same session/, /question tool/, /Always run the companion with `--json`/, /sandbox/i, /elevated permissions/]) {
    assert.match(text, re);
  }
});

test('harness shell quoting keeps the entire special-character argument vector literal', () => {
  const harness = fs.readFileSync(path.join(root, 'harnesses/codex/runtime.md'), 'utf8');
  const running = section(harness, '## Locating and running the companion');
  assert.match(running, /array of literal arguments/);
  assert.match(running, /quote each argument.*companion path, flags and values, task and focus/);
  assert.ok(running.includes(String.raw`'\''`));
  assert.match(running, /newlines and trailing newlines/);
  assert.match(running, /Avoid raw interpolation and double quotes alone/);
  assert.match(running, /Do not capture the task text with shell command substitution/);

  const argv = [
    "/test/path with spaces and 'quotes'",
    '--model', 'literal "$(printf model)"',
    '--', '  one "two" \'three\' $(printf body) `printf tick`\n    --write\n\n',
  ];
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const args = [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...argv];
  const result = spawnSync('sh', ['-c', args.map(quote).join(' ')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), argv);
});

test('a relocated runtime finds its own prompt and schema and works on the target project', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-layout-')));
  try {
    const installed = path.join(tmp, 'installed plugin');
    const project = path.join(tmp, 'target project');
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(installed);
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    fs.cpSync(path.join(root, 'runtime'), path.join(installed, 'runtime'), { recursive: true });
    fs.symlinkSync(path.join(root, 'tests/fixtures/fake-claude'), path.join(bin, 'claude'));
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const git = (...args) => assert.equal(spawnSync('git', args, { cwd: project, encoding: 'utf8' }).status, 0);
    git('init', '-q');
    fs.writeFileSync(path.join(project, 'change.txt'), 'review me\n'); // untracked file in a repo with no commits
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_CLAUDE_LOG: path.join(tmp, 'calls.log'), FAKE_CLAUDE: JSON.stringify({ structured: { verdict: 'approve', summary: 'ok', findings: [], next_steps: [] } }) };
    const run = (...args) => spawnSync(process.execPath, [path.join(installed, 'runtime/claude-companion.mjs'), ...args], { cwd: project, env, encoding: 'utf8', timeout: 20000 });
    const r = run('adversarial-review', '--json', '--wait', 'focus here');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const call = JSON.parse(fs.readFileSync(path.join(tmp, 'calls.log'), 'utf8').trim().split('\n').find((l) => l.includes('"-p"')));
    assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(project), 'Claude runs in the target project');
    assert.match(call.argv.at(-1), /Target: working tree diff/);
    assert.match(call.argv[call.argv.indexOf('--json-schema') + 1], /"verdict"/);
    assert.ok(fs.existsSync(path.join(project, '.cc-plugin/jobs')), 'state is in the target project');
    assert.equal(fs.existsSync(path.join(installed, '.cc-plugin')), false);
    assert.equal(run('result', '--json').status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the internal --resume-job never appears in the README; the rescue skill asks with the candidate id and summary', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /--resume-job/);
  const skill = fs.readFileSync(path.join(root, 'skills/rescue/SKILL.md'), 'utf8');
  const section = skill.slice(skill.indexOf('## Resume or new session'), skill.indexOf('## Foreground and background'));
  assert.match(section, /question text must name the candidate: its `id` and its `summary`/);
  assert.match(section, /`id` shown in the question/);
});
