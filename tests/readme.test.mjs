import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { makeSandbox, root } from './helpers.mjs';

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

function unwrapProse(text) {
  return text.replace(/\r\n/g, '\n')
    .replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '')
    .split(/\n(?:[ \t]*\n)+/)
    .map((paragraph) => paragraph.replace(/\n(?![ \t]*(?:(?:[-+*]|\d+[.)]|#{1,6}|>)[ \t]|\|))[ \t]*/g, ' '))
    .join('\n\n');
}

const prose = unwrapProse(readme);

test('README prose checks allow soft wraps within paragraphs and list items', () => {
  const wrapped = 'A paragraph\ncontinued.\n\n- First item\n  continued.\n- Second item';
  assert.equal(unwrapProse(wrapped), 'A paragraph continued.\n\n- First item continued.\n- Second item');
});

// 9.3: every command shown in a fenced block of the README runs as written
// (from a checkout root; here against a sandbox project with the fake claude).
// Expected exit code per README command (the sandbox runs the commands in the README's order, so
// `result` finds the rescue just before it, and `cancel` finds nothing running).
const EXPECTED_EXIT = {
  setup: 0,
  review: 0,
  'review-estimate': 0,
  'adversarial-review': 0,
  rescue: 0,
  'resume-candidate': 0,
  status: 0,
  result: 0,
  cancel: 1,
};

test('9.3 README command blocks run verbatim', () => {
  const commands = [...readme.matchAll(/```bash\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1].split('\n'))
    .filter((l) => l.startsWith('node runtime/claude-companion.mjs'));
  assert.ok(commands.length >= 8, 'the README documents the companion commands');
  const sb = makeSandbox();
  try {
    sb.write('change.txt', 'x\n');
    // the checkout layout: runtime/ next to the working directory's parent
    fs.symlinkSync(path.join(root, 'runtime'), path.join(sb.repo, 'runtime'));
    sb.git(['add', '-A']); // runtime/ is a symlink inside the project: harmless
    for (const line of commands) {
      const r = spawnSync('sh', ['-c', line], { cwd: sb.repo, env: sb.env({ fake: {} }), encoding: 'utf8', timeout: 30000 });
      const sub = line.split(/\s+/)[2];
      assert.ok(sub in EXPECTED_EXIT, `${line}: no expected exit code defined`);
      assert.equal(r.status, EXPECTED_EXIT[sub], `${line}: exit ${r.status}\n${r.stdout}${r.stderr}`);
      assert.doesNotMatch(r.stdout + r.stderr, /Unknown command|Usage: node claude-companion|SyntaxError|\n\s+at /, line);
    }
  } finally {
    sb.cleanup();
  }
});

test('README describes explicit Rescue handoff and proactive diagnosis separately', () => {
  assert.match(prose, /Explicit handoff/);
  assert.match(prose, /shows Claude’s answer verbatim/);
  assert.match(prose, /Proactive diagnosis/);
  assert.match(prose, /Codex checks the conclusion/);
  assert.match(prose, /concrete benefit/);
});

test('README explains the shared review estimate and when its recommendation applies', () => {
  assert.match(prose, /review-estimate --json/);
  assert.match(prose, /estimate error or empty target is relayed verbatim.*before any question or launch/);
  assert.match(prose, /no usable response.*default to background.*valid nonempty target.*default to background.*size is unknown or the host cannot ask/);
  assert.match(prose, /Otherwise the host asks once about the known-size target/);
  assert.match(prose, /two paths.*200 lines/);
  assert.match(prose, /previously selected mode/);
});

test('README describes read-only tools, fixed evidence and the workspace capture boundary', () => {
  assert.match(prose, /Read.*Glob.*Grep.*StructuredOutput/);
  assert.match(prose, /review-input\.txt/);
  assert.match(prose, /concurrent edits can combine content from different times/);
  assert.match(prose, /coverage.*incomplete|incomplete.*coverage/i);
  assert.match(prose, /can contain untracked/);
  assert.match(prose, /Claude cannot use tools to run commands or tests, edit files, delegate work, or call external tools/);
  assert.match(prose, /User-installed global hooks can still run, and the companion writes job records/);
  assert.doesNotMatch(prose, /These runs cannot execute/);
});

test('README separates workspace discovery from per-thread defaults and documents local record writes', () => {
  assert.match(readme, /^node runtime\/claude-companion\.mjs status --workspace --all$/m);
  assert.match(prose, /same worktree/);
  assert.match(prose, /status.*result.*may record/);
  assert.match(prose, /Cancellation keeps the record/);
  assert.match(prose, /50 most recent terminal jobs without remaining processes/);
  assert.doesNotMatch(prose, /records stay until you `cancel`/);
});

test('README explains when a background launch collects the original result', () => {
  assert.match(prose, /only for launch/);
  assert.match(prose, /same ID/);
  assert.match(prose, /Stopping the wait leaves the job running/);
});
