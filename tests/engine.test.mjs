import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { buildClaudeArgs } from '../runtime/lib/claude.mjs';
import { judge, phaseOf, progressLines, resultEvent, sessionEstablished, parseEvents } from '../runtime/lib/judge.mjs';
import { isAlive, makeSandbox, sleep, waitFor } from './helpers.mjs';

const psField = (field, pid) => spawnSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).stdout.trim();
const LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/;

// --- 3.1 / 3.2 ----------------------------------------------------------------

test('3.1 the fake claude is picked up through PATH', () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['setup', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.json().claude.version, /Claude Code/);
    assert.equal(sb.calls()[0].argv[0], '--version');
  } finally {
    sb.cleanup();
  }
});

test('3.2 argv construction for each combination, unset options are absent', () => {
  const base = { prompt: 'do it', permissionMode: 'plan' };
  assert.deepEqual(buildClaudeArgs({ ...base, sessionId: 'S1' }), [
    '-p', '--output-format', 'stream-json', '--verbose', '--session-id', 'S1', '--permission-mode', 'plan', '--setting-sources', 'user',
    '--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--disable-slash-commands', '--permission-prompts', 'none', '--', 'do it',
  ]);
  const resumed = buildClaudeArgs({ ...base, permissionMode: 'auto', resumeId: 'R1', sessionId: 'ignored', model: 'haiku', effort: 'low' });
  assert.deepEqual(resumed, [
    '-p', '--output-format', 'stream-json', '--verbose', '--resume', 'R1', '--permission-mode', 'auto', '--model', 'haiku', '--effort', 'low', '--', 'do it',
  ]);
  assert.ok(!resumed.includes('--session-id'));
  assert.ok(!resumed.includes('--setting-sources'), 'a writable run keeps the project settings');
  // --setting-sources user appears if and only if the mode is plan, on fresh runs and on resumes alike
  for (const permissionMode of ['plan', 'auto']) {
    for (const extra of [{ sessionId: 'S' }, { resumeId: 'R' }]) {
      const args = buildClaudeArgs({ prompt: 'p', permissionMode, ...extra });
      const i = args.indexOf('--setting-sources');
      assert.equal(i >= 0, permissionMode === 'plan', `${permissionMode} ${JSON.stringify(extra)}`);
      if (i >= 0) assert.equal(args[i + 1], 'user');
    }
  }
  const schema = buildClaudeArgs({ ...base, sessionId: 'S2', jsonSchema: '{"a":1}' });
  assert.deepEqual(schema.slice(-4), ['--json-schema', '{"a":1}', '--', 'do it']);
  const plain = buildClaudeArgs({ ...base, sessionId: 'S3' });
  for (const flag of ['--model', '--effort', '--json-schema', '--resume']) assert.ok(!plain.includes(flag), flag);
  assert.deepEqual(buildClaudeArgs({ prompt: '--looks-like-a-flag', permissionMode: 'plan', sessionId: 'S4' }).slice(-2), ['--', '--looks-like-a-flag']);
});

test('all read-only companion entry points send the limited tool set to the CLI', () => {
  const sb = makeSandbox();
  try {
    sb.write('change', 'review data');
    for (const kind of ['review', 'adversarial-review', 'rescue']) {
      const args = [kind, '--json', '--wait', ...(kind === 'rescue' ? ['diagnose'] : [])];
      const run = sb.run(args);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const id = run.json().id;
      const [init] = parseEvents(fs.readFileSync(sb.jobFile(id, 'events.jsonl'), 'utf8'));
      assert.deepEqual(init.tools, ['Read', 'Glob', 'Grep', ...(kind === 'adversarial-review' ? ['StructuredOutput'] : [])]);
      const argv = sb.runs().at(-1).argv;
      assert.ok(argv.includes('--strict-mcp-config'));
      assert.ok(argv.includes('--disable-slash-commands'));
      assert.equal(argv[argv.indexOf('--permission-prompts') + 1], 'none');
    }
  } finally {
    sb.cleanup();
  }
});

test('a CLI rejecting the read-only options is never retried with wider tools', () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', 'diagnose'], { env: sb.env({ fake: { refuseTools: true } }) });
    assert.equal(r.status, 1);
    assert.match(r.json().reason, /unknown option '--tools'/);
    assert.equal(sb.runs().length, 1);
  } finally {
    sb.cleanup();
  }
});

test('one Claude version preflight per actual start, none for empty review and estimation', () => {
  const sb = makeSandbox();
  try {
    const checked = () => sb.calls().filter((call) => call.argv[0] === '--version').length;
    assert.equal(sb.run(['review', '--json', '--base', 'main']).json().status, 'empty');
    assert.equal(sb.run(['review-estimate', '--json', '--base', 'main']).json().status, 'empty');
    assert.equal(checked(), 0);
    sb.write('change', 'review data');
    assert.equal(sb.run(['review-estimate', '--json']).json().status, 'ready');
    assert.equal(checked(), 0);
    assert.equal(sb.run(['review', '--json', '--wait']).json().status, 'completed');
    assert.equal(checked(), 1);
    assert.equal(sb.run(['adversarial-review', '--json', '--wait']).json().status, 'completed');
    assert.equal(checked(), 2);
    assert.equal(sb.run(['rescue', '--json', 'investigate']).json().status, 'completed');
    assert.equal(checked(), 3);
    assert.equal(sb.run(['rescue', '--json', '--resume']).json().status, 'completed');
    assert.equal(checked(), 4);
    assert.equal(sb.run(['rescue', '--json', '--write']).status, 1);
    assert.equal(checked(), 4);
  } finally {
    sb.cleanup();
  }
});

// --- 3.3 foreground -------------------------------------------------------------

test('3.3 foreground: claude leads its own process group, job.json has pids and start times', async () => {
  const sb = makeSandbox();
  try {
    const hold = path.join(sb.tmp, 'hold');
    const run = sb.start(['rescue', '--wait', '--json', 'hold on'], { env: sb.env({ fake: { holdFile: hold } }) });
    const id = await waitFor(() => sb.jobIds().find((i) => fs.existsSync(sb.jobFile(i, 'job.json'))), { what: 'job.json' });
    const job = sb.readJob(id, 'job.json');
    const call = (await waitFor(() => sb.runs()[0], { what: 'claude run' }));
    assert.equal(job.recorder.pid, run.child.pid);
    assert.equal(job.group.pgid, call.pid);
    assert.equal(call.pgid, call.pid, 'claude is a process group leader');
    assert.notEqual(call.pgid, Number(psField('pgid', run.child.pid)), 'different group from the companion');
    assert.match(job.recorder.lstart, LSTART);
    assert.equal(job.recorder.lstart, psField('lstart', run.child.pid).replace(/\s+/g, ' '));
    assert.equal(job.group.lstart, psField('lstart', call.pid).replace(/\s+/g, ' '));
    assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), false, 'still running');
    fs.writeFileSync(hold, '');
    const out = await run.done;
    assert.equal(out.status, 0);
    assert.equal(out.json().status, 'completed');
    const final = sb.readJob(id, 'final.json');
    assert.equal(final.status, 'completed');
    assert.equal(final.result, 'fake answer');
    assert.equal(final.exitCode, 0);
    const events = fs.readFileSync(sb.jobFile(id, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).type, 'system', 'events after the result event are kept');
  } finally {
    sb.cleanup();
  }
});

// --- 3.4 background -------------------------------------------------------------

test('3.4 background: id returned before claude ends, worker records the final state itself', async () => {
  const sb = makeSandbox();
  try {
    const hold = path.join(sb.tmp, 'hold');
    const r = sb.run(['rescue', '--background', '--json', 'long task'], { env: sb.env({ fake: { holdFile: hold } }) });
    assert.equal(r.status, 0, r.stderr);
    const { id } = r.json();
    assert.equal(sb.readJob(id, 'job.json').recorder.pid, sb.readJob(id, 'job.json').group.pgid, 'worker leads the group');
    assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), false);
    assert.equal(sb.run(['status', id, '--json']).json().status, 'running');
    fs.writeFileSync(hold, '');
    await waitFor(() => fs.existsSync(sb.jobFile(id, 'final.json')), { what: 'worker final.json' });
    assert.equal(sb.readJob(id, 'final.json').status, 'completed');
    const result = sb.run(['result', id, '--json']).json();
    assert.equal(result.status, 'completed');
    assert.equal(result.result, 'fake answer');
  } finally {
    sb.cleanup();
  }
});

test('3.4 background: non-zero exit without a result event is recorded as failed with the exit code', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--background', '--json', 'doomed'], { env: sb.env({ fake: { noResult: true, exitCode: 3, stderr: 'kaboom happened' } }) });
    const { id } = r.json();
    await waitFor(() => fs.existsSync(sb.jobFile(id, 'final.json')), { what: 'worker final.json' });
    const final = sb.readJob(id, 'final.json');
    assert.equal(final.status, 'failed');
    assert.equal(final.exitCode, 3);
    assert.match(final.reason, /code 3.*kaboom happened/);
    const res = sb.run(['result', id, '--json']);
    assert.equal(res.status, 0, 'result reports the failure; it is not itself an error');
    assert.equal(res.json().status, 'failed');
  } finally {
    sb.cleanup();
  }
});

// --- 3.5 judge ------------------------------------------------------------------

const ok = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's' };

test('3.5 judge: result event wins even when other events follow it', () => {
  const events = [{ type: 'system' }, ok, { type: 'system', subtype: 'ui_status' }];
  assert.equal(resultEvent(events), ok);
  assert.deepEqual(judge({ events, exitCode: 0 }), { status: 'completed', result: 'done', sessionId: 's' });
  assert.equal(judge({ events: [{ ...ok, structured_output: { a: 1 } }], exitCode: 0 }).structured.a, 1);
});

test('3.5 judge: error result events are failures (is_error, or non-success subtype)', () => {
  const a = judge({ events: [{ ...ok, is_error: true, result: 'API exploded' }], exitCode: 1 });
  assert.deepEqual([a.status, a.reason], ['failed', 'API exploded']);
  const b = judge({ events: [{ ...ok, subtype: 'error_max_turns', is_error: true, result: '', errors: ['too many turns'] }] });
  assert.deepEqual([b.status, b.reason], ['failed', 'too many turns']);
});

test('3.5 judge: no result event', () => {
  const failed = judge({ events: [], exitCode: 2, stderr: 'line1\nOAuth token invalid' });
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason, /code 2: line1\nOAuth token invalid/);
  assert.equal(failed.auth, true);
  // the auth line comes first and is followed by far more than the 1500 characters shown as the reason
  const longTail = judge({ events: [], exitCode: 1, stderr: `Not logged in\n${'diagnostic line\n'.repeat(200)}` });
  assert.equal(longTail.auth, true);
  assert.ok(!longTail.reason.includes('Not logged in'), 'the displayed reason stays truncated to the tail');
  assert.equal(judge({ events: [], exitCode: 0 }).status, 'unknown');
  assert.equal(judge({ events: [], exitCode: null, signal: 'SIGKILL' }).status, 'unknown');
  assert.equal(judge({ events: [] }).status, 'unknown', 'exit code unknown (fallback path)');
  const spawned = judge({ events: [], spawnError: new Error('spawn claude ENOENT') });
  assert.deepEqual([spawned.status, spawned.reason], ['failed', 'Failed to start: spawn claude ENOENT']);
});

test('3.5 judge: sessions with authentication-failure results are not established', () => {
  const authEvents = [
    { type: 'assistant', error: 'authentication_failed', message: { content: [] } },
    { type: 'result', subtype: 'success', is_error: true, api_error: 'no_credential', result: 'Not logged in', session_id: 's' },
  ];
  assert.equal(sessionEstablished(authEvents), false);
  assert.equal(judge({ events: authEvents, exitCode: 1 }).auth, true);
  assert.equal(sessionEstablished([ok]), true);
  assert.equal(sessionEstablished([{ ...ok, is_error: true, result: 'overloaded', api_error_status: 529 }]), true);
  assert.equal(sessionEstablished([]), false);
});

test('3.5 progress lines come from tool_use blocks', () => {
  const use = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
  const events = [use('Read', { file_path: 'a.js' }), use('Edit', { file_path: 'src/x.ts' }), use('Bash', { command: 'npm test' })];
  assert.deepEqual(progressLines(events), ['Reading: a.js', 'Editing: src/x.ts', 'Running: npm test']);
  assert.deepEqual(progressLines(events, 2), ['Editing: src/x.ts', 'Running: npm test']);
  assert.equal(phaseOf(events), 'running');
  assert.equal(phaseOf([...events, ok]), 'finalizing');
  assert.equal(phaseOf([]), 'queued');
  assert.deepEqual(parseEvents('{"type":"a"}\nnot json\n{"type":'), [{ type: 'a' }]);
});

function runAndGetFinal(sb, args, fake, env = {}) {
  const r = sb.run(args, { env: sb.env({ fake, ...env }) });
  const id = sb.jobIds().at(-1);
  return { r, id, final: sb.readJob(id, 'final.json') };
}

test('3.5 end to end: each outcome through a foreground run', () => {
  const sb = makeSandbox();
  try {
    let t = runAndGetFinal(sb, ['rescue', '--wait', '--json', 'a'], { toolCalls: [{ name: 'Bash', input: { command: 'ls' } }], answer: 'ok' });
    assert.equal(t.final.status, 'completed');
    t = runAndGetFinal(sb, ['rescue', '--wait', '--json', 'b'], { resultExtra: { is_error: true, result: 'model fell over' } });
    assert.deepEqual([t.final.status, t.final.reason, t.r.status], ['failed', 'model fell over', 1]);
    t = runAndGetFinal(sb, ['rescue', '--wait', '--json', 'c'], { noResult: true, exitCode: 4, stderr: 'plain stderr' });
    assert.match(t.final.reason, /code 4: plain stderr/);
    t = runAndGetFinal(sb, ['rescue', '--wait', '--json', 'd'], { noResult: true, exitCode: 0 });
    assert.equal(t.final.status, 'unknown');
    t = runAndGetFinal(sb, ['rescue', '--wait', '--json', 'e'], { noResult: true, signal: 'SIGKILL' });
    assert.equal(t.final.status, 'unknown');
    assert.equal(t.final.signal, 'SIGKILL');
  } finally {
    sb.cleanup();
  }
});

for (const [name, mode, kind] of [['foreground', '--wait', 'claude'], ['background', '--background', 'worker']]) {
  test(`3.5 spawn failure (${name}): the job exists and is failed with the spawn error`, async () => {
    const sb = makeSandbox();
    try {
      const r = sb.run(['rescue', mode, '--json', 'never starts'], { env: sb.env({ CC_PLUGIN_TEST_SPAWN_FAIL: kind }) });
      assert.notEqual(r.status, 0);
      assert.equal(r.stderr, '');
      const ids = sb.jobIds();
      assert.equal(ids.length, 1, 'a record exists, unlike the missing-CLI case');
      const id = ids[0];
      const status = sb.run(['status', id, '--json']).json();
      assert.equal(status.status, 'failed');
      assert.match(status.reason, /Failed to start: .*ENOENT/);
      const res = sb.run(['result', id, '--json']).json();
      assert.equal(res.status, 'failed');
      assert.match(res.reason, /Failed to start: .*ENOENT/);
      assert.equal(sb.runs().length, 0, 'claude never ran');
    } finally {
      sb.cleanup();
    }
  });
}

test('3.5 the stub child outlives claude: processes are tracked after the result', async () => {
  const sb = makeSandbox();
  try {
    const pidFile = path.join(sb.tmp, 'child.pid');
    const r = sb.run(['rescue', '--wait', '--json', 'spawns a child'], { env: sb.env({ fake: { childSleepMs: 30000 }, FAKE_CLAUDE_CHILD_PIDFILE: pidFile }) });
    assert.equal(r.status, 0, r.stderr);
    const out = r.json();
    assert.equal(out.status, 'completed');
    assert.equal(out.hasProcess, true, 'the foreground result reports the leftover processes');
    assert.match(out.text, /Processes are still running\. Stop them with: cancel task-/);
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(isAlive(childPid));
    const status = sb.run(['status', '--json']).json();
    assert.equal(status.withProcesses.length, 1, 'completed but processes remain');
    process.kill(childPid, 'SIGKILL');
  } finally {
    sb.cleanup();
  }
});

// A foreground run that receives a signal records `cancelled` and takes claude's whole process group with it.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`3.3 foreground companion receiving ${signal}: cancelled, and the claude process group is gone`, async () => {
    const sb = makeSandbox();
    try {
      const pidFile = path.join(sb.tmp, 'child.pid');
      const run = sb.start(['rescue', '--wait', '--json', 'long task'], {
        env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'never'), childSleepMs: 60000 }, FAKE_CLAUDE_CHILD_PIDFILE: pidFile }),
      });
      await waitFor(() => sb.runs().length === 1 && fs.existsSync(pidFile) && sb.jobIds().length === 1 && fs.existsSync(sb.jobFile(sb.jobIds()[0], 'job.json')), { what: 'claude running' });
      const { pid: claudePid, pgid } = sb.runs()[0];
      const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
      const groupAlive = () => {
        try {
          process.kill(-pgid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.ok(groupAlive() && isAlive(claudePid) && isAlive(childPid));
      run.child.kill(signal);
      const out = await run.done;
      assert.equal(out.stderr.includes('ReferenceError'), false, out.stderr);
      assert.notEqual(out.status, 0);
      assert.equal(out.json().status, 'cancelled');
      assert.equal(sb.readJob(sb.jobIds()[0], 'final.json').status, 'cancelled');
      await waitFor(() => !groupAlive(), { what: 'the claude process group to disappear' });
      assert.ok(!isAlive(claudePid) && !isAlive(childPid));
    } finally {
      sb.cleanup();
    }
  });
}

test('3.3 foreground companion receiving SIGTERM while claude ignores SIGTERM: escalates to SIGKILL, exits, stays cancelled', async () => {
  const sb = makeSandbox();
  try {
    const run = sb.start(['rescue', '--wait', '--json', 'stubborn task'], {
      env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'never'), ignoreTerm: true, childSleepMs: 60000 } }),
    });
    await waitFor(() => sb.runs().length === 1 && sb.jobIds().length === 1 && fs.existsSync(sb.jobFile(sb.jobIds()[0], 'job.json')), { what: 'claude running' });
    const { pid: claudePid, pgid } = sb.runs()[0];
    await sleep(300); // let the stub install its SIGTERM handler
    const groupAlive = () => {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const started = Date.now();
    run.child.kill('SIGTERM');
    run.child.kill('SIGTERM'); // a second signal must not start another round
    const out = await run.done;
    assert.ok(Date.now() - started < 15000, 'the companion did not hang');
    assert.ok(Date.now() - started >= 2500, 'SIGTERM was given its grace period before SIGKILL');
    assert.notEqual(out.status, 0);
    assert.equal(out.json().status, 'cancelled');
    assert.equal(sb.readJob(sb.jobIds()[0], 'final.json').status, 'cancelled');
    await waitFor(() => !groupAlive(), { what: 'the claude process group to be killed' });
    assert.ok(!isAlive(claudePid));
  } finally {
    sb.cleanup();
  }
});

for (const [name, mode, kind] of [['foreground claude', '--wait', 'claude-throw'], ['background worker', '--background', 'worker-throw'], ['background claude (in the worker)', '--background', 'claude-throw']]) {
  test(`3.5 a spawn() that throws synchronously (${name}) is a failed job, not a crash`, async () => {
    const sb = makeSandbox();
    try {
      const r = sb.run(['rescue', mode, '--json', 'never starts'], { env: sb.env({ CC_PLUGIN_TEST_SPAWN_FAIL: kind }) });
      assert.equal(r.stderr, '', r.stdout);
      const id = sb.jobIds()[0];
      assert.ok(id, 'a job record exists');
      await waitFor(() => fs.existsSync(sb.jobFile(id, 'final.json')), { what: 'the failed final state' });
      for (const cmd of ['status', 'result']) {
        const v = sb.run([cmd, id, '--json']).json();
        assert.equal(v.status, 'failed', cmd);
        assert.match(v.reason, /Failed to start: /, cmd);
      }
      assert.equal(sb.runs().length, 0, 'claude never ran');
    } finally {
      sb.cleanup();
    }
  });
}

test('3.3 foreground SIGTERM when claude cannot be stopped: one JSON object, empty stderr, non-zero exit, job stays cancelled with processes', async () => {
  const sb = makeSandbox();
  try {
    const run = sb.start(['rescue', '--wait', '--json', 'stuck task'], {
      env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'never') }, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: '*' }),
    });
    await waitFor(() => sb.runs().length === 1 && sb.jobIds().length === 1 && fs.existsSync(sb.jobFile(sb.jobIds()[0], 'job.json')), { what: 'claude running' });
    const id = sb.jobIds()[0];
    run.child.kill('SIGTERM');
    const out = await run.done;
    assert.notEqual(out.status, 0);
    assert.equal(out.stderr, '');
    const data = JSON.parse(out.stdout); // exactly one JSON object
    assert.equal(data.id, id);
    assert.equal(data.status, 'cancelled');
    assert.equal(data.hasProcess, true);
    assert.match(data.text, /Processes are still running\. Stop them with: cancel /);
    assert.equal(sb.readJob(id, 'final.json').status, 'cancelled');
    assert.ok(isAlive(sb.runs()[0].pid), 'the stuck claude is still there for status to report');
  } finally {
    sb.cleanup();
  }
});
