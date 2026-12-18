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

test('the plugin declares no hooks: no hooks/ directory, no hook script, no manifest entry (Codex does not load plugin hooks)', () => {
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
    assert.match(text, /git diff --shortstat/, name);
    // the estimate resolves the target like the runtime: --base, explicit scope, then auto (dirty tree vs clean)
    assert.match(text, /`--base <ref>` wins/, name);
    assert.match(text, /`--scope auto` or no scope/, name);
    assert.match(text, /if it is clean, it is a branch review against the default branch/, name);
    assert.match(text, /cannot be determined, the size is unclear: recommend background/, name);
    // default branch resolved exactly like detectDefaultBranch: local first, then origin/
    assert.match(text, /if `refs\/heads\/<name>` exists use `<name>`, otherwise `origin\/<name>`/, name);
    assert.match(text, /`main`, `master`, `trunk` in that order, each local branch first and then `origin\/<name>`/, name);
    assert.doesNotMatch(text, /symbolic-ref --short/, name);
    // the companion's answer is looked at before anything is announced
    assert.equal((text.match(/Look at the response first:/g) || []).length, 2, `${name}: both flows`);
    assert.equal((text.match(/An `error` field: relay `error` as is and stop\./g) || []).length, 2, name);
    assert.match(text, /A non-zero exit without `error` is a failed or cancelled job: its `text` carries the reason/, name);
    assert.match(text, /including a non-zero exit without `error`, and `status` `empty`, `failed` or `cancelled`\): show the `text` field verbatim/, name);
    assert.match(text, /`status` is `empty` or `failed` \(a non-zero exit without `error`\): show the `text` field as is; nothing was started/, name);
    assert.match(text, /Only when `status` is `running` and an `id` is present: give the user the `id`/, name);
    assert.match(text, /exactly once/, name);
    assert.match(text, /`Wait for results`/, name);
    assert.match(text, /`Run in background`/, name);
    assert.match(text, /including unclear size, recommend background/, name);
    assert.match(text, /skip the question and use the background flow/, name);
    assert.match(text, /Do not poll in this turn/, name);
    assert.match(text, /verbatim/, name);
    assert.match(text, /do not fix|Do not fix/, name);
    assert.match(text, /--json/, name);
  }
  assert.match(skill('adversarial-review'), /Control flags must come before the focus text/);
});

test('6.4 rescue skill: write rule, empty task, resume question, delivery, proactive delegation', () => {
  const text = skill('rescue');
  assert.match(text, /Add `--write` only when the current request authorizes changes/);
  assert.match(text, /Decide again on every call, including `--resume`/);
  assert.match(text, /ask what Claude should do and do not start anything/);
  assert.match(text, /only `--fresh` or `--background` was given/);
  assert.match(text, /Only when it returns `available: true`, ask once/);
  assert.match(text, /Continue current Claude session \(Recommended\)/);
  assert.match(text, /--resume-job <id>/);
  const proactive = section(text, '## Proactive delegation');
  assert.doesNotMatch(proactive, /--background/);
  assert.match(proactive, /always run in the foreground/);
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
  for (const re of [/target project as `workdir`/, /two directories above/, /same session/, /question tool/, /Always run the companion with `--json`/, /sandbox/i, /elevated permissions/]) {
    assert.match(text, re);
  }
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
