import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { COMPANION, makeSandbox } from './helpers.mjs';

const toolCalls = ['ls', 'pwd', 'cat a.txt', 'git status'].map((command) => ({ name: 'Bash', input: { command } }));
const answer = 'The files are:\n```json\n{"files": ["a.txt"], "note": "not the output"}\n```\n{"also": "json-like"}';

// Captured separately, then both streams merged into one pipe.
function bothWays(sb, args, env) {
  const split = sb.run(args, { env });
  const merged = spawnSync('sh', ['-c', `"${process.execPath}" "${COMPANION}" ${args.map((a) => `'${a}'`).join(' ')} 2>&1`], { cwd: sb.repo, env, encoding: 'utf8' });
  return { split, merged };
}

test('7.4 rescue --wait --json: one object on stdout, empty stderr, parseable when merged', () => {
  const sb = makeSandbox();
  try {
    const env = sb.env({ fake: { toolCalls, answer } });
    const { split, merged } = bothWays(sb, ['rescue', '--wait', '--json', '列出仓库根目录下的文件'], env);
    assert.equal(split.status, 0);
    assert.equal(split.stderr, '');
    const out = split.json();
    assert.equal(out.status, 'completed');
    assert.equal(out.result, answer);
    assert.ok(out.sessionId && out.resumeCommand);
    assert.equal(split.stdout.trim().split('\n').length, 1, 'a single line, a single object');
    assert.equal(merged.status, 0);
    const parsed = JSON.parse(merged.stdout);
    assert.equal(parsed.status, 'completed');
    assert.ok(parsed.sessionId && parsed.resumeCommand, 'status, result and session id are all in the merged output');
    assert.equal(parsed.result, answer);
  } finally {
    sb.cleanup();
  }
});

test('7.4 result --json no-such-id: error object, non-zero exit, empty stderr, parseable when merged', () => {
  const sb = makeSandbox();
  try {
    const { split, merged } = bothWays(sb, ['result', '--json', 'no-such-id'], sb.env());
    assert.notEqual(split.status, 0);
    assert.equal(split.stderr, '');
    assert.match(split.json().error, /No job with id "no-such-id"/);
    assert.notEqual(merged.status, 0);
    assert.match(JSON.parse(merged.stdout).error, /No job with id/);
  } finally {
    sb.cleanup();
  }
});

test('7.4 every subcommand honours --json, including usage and parse errors', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    sb.run(['rescue', '--wait', '--json', 'seed job'], { env: sb.env({ fake: {} }) });
    const cases = [
      [['setup', '--json'], 0],
      [['review', '--json', '--wait'], 0],
      [['review', '--json', 'focus text'], 1], // focus text is refused: error object
      [['adversarial-review', '--json', '--wait', 'x'], 0],
      [['rescue', '--json'], 1],
      [['resume-candidate', '--json'], 0],
      [['status', '--json'], 0],
      [['result', '--json'], 0],
      [['cancel', '--json'], 1],
      [['status', '--json', '--timeout-ms'], 1], // flag without value
    ];
    for (const [args, code] of cases) {
      const r = sb.run(args, { env: sb.env({ fake: { structured: { verdict: 'approve', summary: 's', findings: [], next_steps: [] } } }) });
      assert.equal(r.status, code, args.join(' ') + r.stdout);
      assert.equal(r.stderr, '', args.join(' '));
      const obj = JSON.parse(r.stdout);
      assert.equal(typeof obj, 'object', args.join(' '));
      if (code) assert.equal(typeof obj.error, 'string', args.join(' '));
    }
  } finally {
    sb.cleanup();
  }
});

test('7.4 a value flag followed by --json does not swallow it: JSON error, empty stderr', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    for (const args of [['review', '--base', '--json'], ['adversarial-review', '--scope', '--json'], ['rescue', '--model', '--json']]) {
      const r = sb.run(args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.equal(r.stderr, '', args.join(' '));
      assert.equal(typeof JSON.parse(r.stdout).error, 'string', args.join(' '));
    }
    assert.equal(sb.runs().length, 0);
  } finally {
    sb.cleanup();
  }
});

test('7.4 a --json inside free text is task text, not a control flag', () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--wait', 'print', '--json', 'please'], { env: sb.env({ fake: {} }) });
    assert.equal(sb.runs()[0].argv.at(-1), 'print --json please');
    assert.match(r.stdout, /fake answer/);
    assert.throws(() => JSON.parse(r.stdout), 'plain text output');
  } finally {
    sb.cleanup();
  }
});


test('review-estimate parse errors and empty targets are JSON and never start a job', () => {
  const sb = makeSandbox();
  try {
    for (const args of [['--scope=branch'], ['--wait'], ['--scope'], ['extra']]) {
      const result = sb.run(['review-estimate', '--json', ...args]);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, '');
      assert.equal(typeof result.json().error, 'string');
    }
    const empty = sb.run(['review-estimate', '--json', '--base', 'main']);
    assert.equal(empty.status, 0);
    assert.equal(empty.stderr, '');
    assert.equal(empty.json().status, 'empty');
    assert.deepEqual(sb.calls(), []);
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});


test('workspace is strictly a status list option and fails as one JSON object when misused', () => {
  const sb = makeSandbox();
  try {
    const invalid = [
      ['status', '--workspace', 'any-id'],
      ['status', '--workspace', '--wait'],
      ['status', '--workspace', '--timeout-ms', '0'],
      ['result', '--workspace'],
      ['cancel', '--workspace'],
    ];
    for (const [kind, ...args] of invalid) {
      const result = sb.run([kind, '--json', ...args]);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, '');
      assert.match(result.json().error, /--workspace/);
    }
    const good = sb.run(['status', '--json', '--workspace', '--all']);
    assert.equal(good.status, 0);
    assert.deepEqual(good.json().recent, []);
  } finally {
    sb.cleanup();
  }
});


test('background review with an empty target or startup error supplies no id for polling', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    for (const kind of ['review', 'adversarial-review']) {
      const run = (...args) => sb.run([kind, '--json', '--background', ...args], { env: sb.bareEnv() });
      const empty = run('--base', 'main');
      assert.equal(empty.status, 0);
      assert.equal(empty.json().status, 'empty');
      assert.equal(empty.json().id, undefined);
      const badRef = run('--base', 'absent');
      assert.equal(badRef.status, 1);
      assert.match(badRef.json().error, /does not exist/);
      assert.equal(badRef.json().id, undefined);
      sb.write('change', 'review data');
      const missingCli = run('--scope', 'working-tree');
      assert.equal(missingCli.status, 1);
      assert.match(missingCli.json().error, /not found on PATH/);
      assert.equal(missingCli.json().id, undefined);
    }
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});
