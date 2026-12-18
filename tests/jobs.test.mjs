import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import { isAlive, makeSandbox, sleep, waitFor } from './helpers.mjs';
import { root as pluginRoot } from './helpers.mjs';
import { cancelJob } from '../runtime/lib/jobs.mjs';
import * as store from '../runtime/lib/store.mjs';

const A = { CODEX_THREAD_ID: 'thread-A' };
const B = { CODEX_THREAD_ID: 'thread-B' };

function bg(sb, task, fake, env = A, cwd = sb.repo) {
  const r = sb.run(['rescue', '--json', '--background', task], { cwd, env: sb.env({ fake, ...env }) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.json().id;
}
const jobOf = (sb, id, cwd = sb.repo) => sb.readJob(id, 'job.json', cwd);
const hasFinal = (sb, id, cwd = sb.repo) => fs.existsSync(sb.jobFile(id, 'final.json', cwd));
const trashEntries = (sb, id) => {
  try {
    return fs.readdirSync(path.join(sb.stateDir(), 'trash')).filter((n) => n.startsWith(id));
  } catch {
    return [];
  }
};
const hold = (sb, name = 'hold') => path.join(sb.tmp, name);
const eventsHave = (sb, id, text) => {
  try {
    return fs.readFileSync(sb.jobFile(id, 'events.jsonl'), 'utf8').includes(text);
  } catch {
    return false;
  }
};

// --- 7.1 status ------------------------------------------------------------------

test('7.1 crashed jobs are judged from the event log: completed / failed / unknown', async () => {
  const sb = makeSandbox();
  try {
    const cases = [
      ['completed', { holdFile: hold(sb, 'h1'), events: [{ type: 'result', subtype: 'success', is_error: false, result: 'early answer', session_id: 's' }] }],
      ['failed', { holdFile: hold(sb, 'h2'), events: [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'model blew up', session_id: 's' }] }],
      ['unknown', { holdFile: hold(sb, 'h3') }],
    ];
    const ids = {};
    for (const [expected, fake] of cases) {
      ids[expected] = bg(sb, expected, { ...fake, noResult: true });
      await waitFor(() => eventsHave(sb, ids[expected], fake.events ? '"type":"result"' : '"subtype":"init"'), { what: 'events written' });
      process.kill(-jobOf(sb, ids[expected]).group.pgid, 'SIGKILL'); // worker + claude
    }
    await waitFor(() => Object.values(ids).every((id) => !isAlive(jobOf(sb, id).group.pgid)));
    for (const [expected, id] of Object.entries(ids)) {
      const s = sb.run(['status', id, '--json'], { env: sb.env(A) }).json();
      assert.equal(s.status, expected, id);
      if (expected === 'failed') assert.equal(s.reason, 'model blew up');
      const r = sb.run(['result', id, '--json'], { env: sb.env(A) }).json();
      assert.equal(r.status, expected, 'status and result agree');
    }
    assert.equal(sb.run(['result', ids.completed, '--json']).json().result, 'early answer');
  } finally {
    sb.cleanup();
  }
});

test('7.1 only the worker dies: the job stays running and cancel stops claude', async () => {
  const sb = makeSandbox();
  try {
    const id = bg(sb, 'orphaned', { holdFile: hold(sb) });
    const job = jobOf(sb, id);
    await waitFor(() => sb.runs().length === 1);
    process.kill(job.recorder.pid, 'SIGKILL');
    await waitFor(() => !isAlive(job.recorder.pid));
    assert.equal(sb.run(['status', id, '--json']).json().status, 'running');
    assert.equal(hasFinal(sb, id), false);
    const c = sb.run(['cancel', id, '--json']);
    assert.equal(c.status, 0, c.stdout);
    await waitFor(() => !isAlive(sb.runs()[0].pid), { what: 'claude stub terminated' });
    assert.equal(sb.readJob(id, 'final.json').status, 'cancelled');
  } finally {
    sb.cleanup();
  }
});

test('7.1 foreground: a failed run is still "running" until the companion records it', async () => {
  const sb = makeSandbox();
  try {
    const gate = path.join(sb.tmp, 'gate');
    const run = sb.start(['rescue', '--wait', '--json', 'dies'], { env: sb.env({ fake: { noResult: true, exitCode: 5, stderr: 'auth exploded' }, CC_PLUGIN_TEST_HOLD_FINAL: gate }) });
    await waitFor(() => fs.readdirSync(sb.tmp).some((f) => f.startsWith('gate.waiting-')));
    const id = sb.jobIds()[0];
    await waitFor(() => !isAlive(sb.runs()[0].pid));
    assert.equal(sb.run(['status', id, '--json']).json().status, 'running');
    const early = sb.run(['result', id, '--json']);
    assert.notEqual(early.status, 0);
    assert.match(early.json().error, /still running/);
    fs.writeFileSync(gate, '');
    const out = await run.done;
    assert.notEqual(out.status, 0);
    assert.equal(out.json().status, 'failed');
    const after = sb.run(['status', id, '--json']).json();
    assert.equal(after.status, 'failed');
    assert.match(after.reason, /code 5: auth exploded/);
    assert.match(sb.run(['result', id, '--json']).json().reason, /code 5: auth exploded/);
  } finally {
    sb.cleanup();
  }
});

test('7.1 a cancelled job with live processes is listed even after nine more jobs finish', async () => {
  const sb = makeSandbox();
  try {
    const a = bg(sb, 'victim', { holdFile: hold(sb) });
    const pgid = jobOf(sb, a).group.pgid;
    const cancel = sb.run(['cancel', a], { env: sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pgid) }) });
    assert.notEqual(cancel.status, 0);
    for (let i = 0; i < 9; i++) sb.run(['rescue', '--wait', '--json', `filler ${i}`], { env: sb.env({ fake: {}, ...A }) });
    const status = sb.run(['status', '--json'], { env: sb.env(A) }).json();
    assert.deepEqual(status.withProcesses.map((j) => j.id), [a]);
    assert.equal(status.withProcesses[0].status, 'cancelled');
    assert.equal(status.recent.length, 8, 'default list is capped, the process-holding job sits outside the cap');
    assert.match(sb.run(['status'], { env: sb.env(A) }).stdout, /cancelled \(processes still running\)/);
    assert.equal(sb.run(['status', '--all', '--json'], { env: sb.env(A) }).json().recent.length, 8, '9 finished fillers: latest + 8');
    assert.match(sb.run(['status', a], { env: sb.env(A) }).stdout, /cancel .*/);
  } finally {
    sb.cleanup();
  }
});

test('7.1 status <id> --wait: finishes, times out, and refuses to run without an id', async () => {
  const sb = makeSandbox();
  try {
    const id = bg(sb, 'wait for me', { holdFile: hold(sb) });
    const t0 = Date.now();
    const timedOut = sb.run(['status', id, '--wait', '--timeout-ms', '800', '--json']).json();
    assert.equal(timedOut.status, 'running');
    assert.equal(timedOut.timedOut, true);
    assert.ok(Date.now() - t0 < 5000);
    const waiting = sb.start(['status', id, '--wait', '--json']);
    await sleep(300);
    fs.writeFileSync(hold(sb), '');
    const done = (await waiting.done).json();
    assert.equal(done.status, 'completed');
    assert.equal(done.timedOut, false);
    const bad = sb.run(['status', '--wait', '--json']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.json().error, /requires a job id/);
  } finally {
    sb.cleanup();
  }
});

test('7.1 status lists running jobs with progress, then latest finished, then the rest', async () => {
  const sb = makeSandbox();
  try {
    const older = sb.run(['rescue', '--wait', '--json', 'older'], { env: sb.env({ fake: {}, ...A }) }).json();
    sb.run(['rescue', '--wait', '--json', 'newer'], { env: sb.env({ fake: {}, ...A }) });
    const tools = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ name: 'Bash', input: { command: `echo ${x}` } }));
    const id = bg(sb, 'in flight', { toolCalls: tools, holdFile: hold(sb) });
    await waitFor(() => eventsHave(sb, id, 'echo f'));
    const text = sb.run(['status'], { env: sb.env(A) }).stdout;
    assert.ok(text.indexOf('Active jobs:') < text.indexOf('Latest finished:'));
    assert.ok(text.indexOf('Latest finished:') < text.indexOf('Recent jobs:'));
    assert.match(text, /Running: echo f/);
    assert.doesNotMatch(text, /Running: echo b/, 'at most 4 progress lines');
    assert.match(text, /Latest finished:\n- \S+ \| completed \| rescue \| newer/);
    const recent = text.slice(text.indexOf('Recent jobs:'));
    assert.ok(recent.includes(older.id) && recent.includes(`result ${older.id}`), 'every recent job lists its follow-up command');
    fs.writeFileSync(hold(sb), '');
  } finally {
    sb.cleanup();
  }
});

// --- 7.2 result -------------------------------------------------------------------

test('7.2 result: every terminal state, defaults to the latest finished job of the session', () => {
  const sb = makeSandbox();
  try {
    const ok = sb.run(['rescue', '--wait', '--json', 'a'], { env: sb.env({ fake: { answer: 'the answer' }, ...A }) }).json();
    const failed = sb.run(['rescue', '--wait', '--json', 'b'], { env: sb.env({ fake: { resultExtra: { is_error: true, result: 'nope' } }, ...A }) }).json();
    const unknown = sb.run(['rescue', '--wait', '--json', 'c'], { env: sb.env({ fake: { noResult: true }, ...A }) }).json();
    for (const [job, status] of [[ok, 'completed'], [failed, 'failed'], [unknown, 'unknown']]) {
      const s = sb.run(['status', job.id, '--json'], { env: sb.env(A) }).json();
      const r = sb.run(['result', job.id, '--json'], { env: sb.env(A) }).json();
      assert.equal(s.status, status);
      assert.equal(r.status, status, 'status and result report the same state');
    }
    assert.match(sb.run(['result', ok.id], { env: sb.env(A) }).stdout, /^the answer\n/);
    assert.match(sb.run(['result', unknown.id], { env: sb.env(A) }).stdout, /could not be confirmed/);
    assert.equal(sb.run(['result', '--json'], { env: sb.env(A) }).json().id, unknown.id, 'latest finished by default');
    assert.equal(sb.run(['result', '--json'], { env: sb.env(B) }).status, 1, 'another session has none');
    assert.match(sb.run(['result', 'no-such-id']).stderr, /No job with id/);
  } finally {
    sb.cleanup();
  }
});

test('7.2 result: authentication failures point at setup, running jobs are an error', async () => {
  const sb = makeSandbox();
  try {
    const noEvent = sb.run(['rescue', '--wait', '--json', 'x'], { env: sb.env({ fake: { noResult: true, exitCode: 1, stderr: 'Error: Not logged in' } }) }).json();
    assert.match(sb.run(['result', noEvent.id]).stdout, /Not logged in[\s\S]*setup/);
    const withEvent = sb.run(['rescue', '--wait', '--json', 'y'], {
      env: sb.env({ fake: { resultExtra: { is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login' }, exitCode: 1 } }),
    }).json();
    assert.match(sb.run(['result', withEvent.id]).stdout, /Please run \/login[\s\S]*setup/);
    const id = bg(sb, 'busy', { holdFile: hold(sb) });
    const r = sb.run(['result', id, '--json']);
    assert.notEqual(r.status, 0);
    assert.match(r.json().error, /status .* --wait/);
    fs.writeFileSync(hold(sb), '');
  } finally {
    sb.cleanup();
  }
});

// --- 7.3 cancel -------------------------------------------------------------------

async function unrelatedSleeper() {
  const c = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  c.unref();
  return c;
}

for (const mode of ['foreground', 'background']) {
  test(`7.3 cancel (${mode}): the whole group of the target dies, an unrelated process lives`, async () => {
    const sb = makeSandbox();
    const other = await unrelatedSleeper();
    try {
      const pidFile = path.join(sb.tmp, 'child.pid');
      const fake = { holdFile: hold(sb), childSleepMs: 60000 };
      const env = sb.env({ fake, FAKE_CLAUDE_CHILD_PIDFILE: pidFile, ...A });
      let id;
      let run;
      if (mode === 'background') {
        id = sb.run(['rescue', '--json', '--background', 'task'], { env }).json().id;
      } else {
        run = sb.start(['rescue', '--json', '--wait', 'task'], { env });
        id = await waitFor(() => sb.jobIds().find((i) => fs.existsSync(sb.jobFile(i, 'job.json'))));
      }
      const childPid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')));
      const stubPid = (await waitFor(() => sb.runs()[0])).pid;
      assert.ok(isAlive(childPid) && isAlive(stubPid));
      const c = sb.run(['cancel', id, '--json'], { env: sb.env(A) });
      assert.equal(c.status, 0, c.stdout);
      await waitFor(() => !isAlive(childPid) && !isAlive(stubPid), { what: 'group gone' });
      assert.ok(isAlive(other.pid), 'unrelated process untouched');
      assert.equal(sb.readJob(id, 'final.json').status, 'cancelled');
      if (run) {
        const out = await run.done;
        assert.notEqual(out.status, 0);
        assert.equal(out.json().status, 'cancelled', 'the foreground command reports the cancellation');
      }
      assert.equal(sb.run(['status', id, '--json']).json().status, 'cancelled');
    } finally {
      try { process.kill(-other.pid, 'SIGKILL'); } catch {}
      sb.cleanup();
    }
  });
}

test('7.3 cancel after an interrupted cancel (cancelled recorded, processes alive) finishes the job', async () => {
  const sb = makeSandbox();
  try {
    const id = bg(sb, 'x', { holdFile: hold(sb) });
    const pgid = jobOf(sb, id).group.pgid;
    sb.run(['cancel', id], { env: sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pgid) }) });
    assert.equal(sb.readJob(id, 'final.json').status, 'cancelled');
    assert.ok(isAlive(pgid));
    assert.match(sb.run(['status', id], { env: sb.env(A) }).stdout, /processes are still running|processes still running/i);
    const again = sb.run(['cancel', id, '--json'], { env: sb.env(A) });
    assert.equal(again.status, 0, again.stdout);
    await waitFor(() => !isAlive(pgid));
  } finally {
    sb.cleanup();
  }
});

test('7.3 cancel without id: single candidate only', async () => {
  const sb = makeSandbox();
  try {
    assert.match(sb.run(['cancel', '--json']).json().error, /No running job/);
    const a = bg(sb, 'a', { holdFile: hold(sb, 'ha') });
    const failEnv = (pgid) => sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pgid) });
    sb.run(['cancel', a], { env: failEnv(jobOf(sb, a).group.pgid) }); // A: cancelled, still has processes
    const b = bg(sb, 'b', { holdFile: hold(sb, 'hb') });
    const both = sb.run(['cancel', '--json'], { env: sb.env(A) });
    assert.notEqual(both.status, 0);
    assert.match(both.json().error, /Give the job id/);
    assert.ok(isAlive(jobOf(sb, a).group.pgid) && isAlive(jobOf(sb, b).group.pgid), 'nothing was touched');
    assert.equal(hasFinal(sb, b), false);
    sb.run(['cancel', b], { env: sb.env(A) });
    await waitFor(() => !isAlive(jobOf(sb, b).group.pgid));
    const only = sb.run(['cancel', '--json'], { env: sb.env(A) });
    assert.equal(only.status, 0, only.stdout);
    assert.equal(only.json().id, a);
    await waitFor(() => !isAlive(jobOf(sb, a).group.pgid));
  } finally {
    sb.cleanup();
  }
});

test('7.3 failing to terminate is an error and keeps the effective state; status shows leftover processes', async () => {
  const sb = makeSandbox();
  try {
    // (1) no final state yet -> cancelled
    const a = bg(sb, 'a', { holdFile: hold(sb, 'ha') });
    const pa = jobOf(sb, a).group.pgid;
    const envA = sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pa) });
    const r1 = sb.run(['cancel', a, '--json'], { env: envA });
    assert.notEqual(r1.status, 0);
    assert.equal(sb.readJob(a, 'final.json').status, 'cancelled');
    assert.equal(sb.run(['status', a, '--json']).json().hasProcess, true);
    // (2) already completed but a child process lingers -> stays completed
    const pidFile = path.join(sb.tmp, 'child.pid');
    const done = sb.run(['rescue', '--wait', '--json', 'finished with leftovers'], { env: sb.env({ fake: { childSleepMs: 60000 }, FAKE_CLAUDE_CHILD_PIDFILE: pidFile, ...A }) }).json();
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const pgid = jobOf(sb, done.id).group.pgid;
    const r2 = sb.run(['cancel', done.id, '--json'], { env: sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pgid) }) });
    assert.notEqual(r2.status, 0);
    assert.equal(sb.readJob(done.id, 'final.json').status, 'completed');
    const s = sb.run(['status', done.id, '--json']).json();
    assert.deepEqual([s.status, s.hasProcess], ['completed', true]);
    // a normal cancel terminates the leftovers and leaves the state alone
    const ok = sb.run(['cancel', done.id, '--json'], { env: sb.env(A) });
    assert.equal(ok.status, 0, ok.stdout);
    await waitFor(() => !isAlive(childPid));
    assert.equal(sb.readJob(done.id, 'final.json').status, 'completed');
    fs.writeFileSync(hold(sb, 'ha'), '');
  } finally {
    sb.cleanup();
  }
});

test('7.3 a reused process-group id is not signalled', async () => {
  const sb = makeSandbox();
  const stranger = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  stranger.unref();
  try {
    // forge a record whose group id belongs to an unrelated process with a different start time
    const { createJobDir, writeJobRecord } = await import('../runtime/lib/store.mjs');
    const id = 'forged-1';
    createJobDir(sb.repo, id);
    writeJobRecord(sb.repo, id, {
      id, kind: 'rescue', startedAt: new Date().toISOString(), threadId: null, summary: 'forged',
      recorder: { pid: 999999, lstart: 'Mon Jan  1 00:00:00 2001' },
      group: { pgid: stranger.pid, lstart: 'Mon Jan  1 00:00:00 2001' },
    });
    const status = sb.run(['status', id, '--json']).json();
    assert.equal(status.hasProcess, false);
    assert.notEqual(status.status, 'running');
    const r = sb.run(['cancel', id, '--json']);
    assert.notEqual(r.status, 0);
    assert.match(r.json().error, /not running/);
    await sleep(200);
    assert.ok(isAlive(stranger.pid), 'the unrelated process group received no signal');
    // the same forged record, but with the true start time, is ours and gets stopped
    const { startTime } = await import('../runtime/lib/proc.mjs');
    const id2 = 'forged-2';
    createJobDir(sb.repo, id2);
    writeJobRecord(sb.repo, id2, {
      id: id2, kind: 'rescue', startedAt: new Date().toISOString(), threadId: null, summary: 'real',
      recorder: { pid: 999999, lstart: 'Mon Jan  1 00:00:00 2001' }, group: { pgid: stranger.pid, lstart: startTime(stranger.pid) },
    });
    assert.equal(sb.run(['cancel', id2, '--json']).status, 0);
    await waitFor(() => !isAlive(stranger.pid));
  } finally {
    try { process.kill(-stranger.pid, 'SIGKILL'); } catch {}
    sb.cleanup();
  }
});

test('7.3 the job finishes between cancel\'s inspect and its write: it stays completed and is not reported as cancelled', async () => {
  const sb = makeSandbox();
  try {
    const release = hold(sb);
    const run = sb.start(['rescue', '--wait', '--json', 'racing task'], { env: sb.env({ fake: { holdFile: release }, ...A }) });
    await waitFor(() => sb.jobIds().length === 1 && sb.runs().length === 1, { what: 'the job is running' });
    const id = sb.jobIds()[0];
    // cancel inspects (running), then pauses just before it creates final.json
    const gate = path.join(sb.tmp, 'gate');
    const cancel = sb.start(['cancel', id, '--json'], { env: sb.env({ ...A, CC_PLUGIN_TEST_HOLD_FINAL: gate }) });
    await waitFor(() => fs.readdirSync(sb.tmp).some((f) => f.startsWith('gate.waiting-')), { what: 'cancel paused before link' });
    fs.writeFileSync(release, ''); // the job completes and records `completed`
    assert.equal((await run.done).json().status, 'completed');
    fs.writeFileSync(gate, '');
    const out = await cancel.done;
    assert.equal(out.status, 0, out.stdout + out.stderr);
    const data = out.json();
    assert.equal(data.cancelled, false);
    assert.equal(data.status, 'completed');
    assert.match(data.text, /already ended with state completed/);
    assert.doesNotMatch(data.text, /^Cancelled job/);
    assert.equal(sb.readJob(id, 'final.json').status, 'completed');
  } finally {
    sb.cleanup();
  }
});

// cancelJob is called without awaiting so the record can be removed while it waits on the kill.
test('7.3 the record disappears while cancel waits on the kill: the last known state is reported, never an invented `cancelled`', async () => {
  const sb = makeSandbox();
  try {
    // (1) completed with a leftover child: its state is completed and stays the reported state
    const pidFile = path.join(sb.tmp, 'child.pid');
    const done = sb.run(['rescue', '--wait', '--json', 'finished with leftovers'], { env: sb.env({ fake: { childSleepMs: 60000 }, FAKE_CLAUDE_CHILD_PIDFILE: pidFile, ...A }) }).json();
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const rec1 = store.listJobs(sb.repo).find((r) => r.id === done.id);
    const p1 = cancelJob(sb.repo, rec1);
    store.removeJob(sb.repo, done.id);
    const res1 = await p1;
    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'completed');
    assert.equal(res1.hadFinal, true);
    assert.equal(res1.cleaned, true);
    await waitFor(() => !isAlive(childPid));

    // (2) the kill fails and the record disappears: the failure names the last known state
    const id = bg(sb, 'running', { holdFile: hold(sb, 'h2') });
    const rec2 = store.listJobs(sb.repo).find((r) => r.id === id);
    const savedEnv = process.env.CC_PLUGIN_TEST_KILL_FAIL_PGIDS;
    process.env.CC_PLUGIN_TEST_KILL_FAIL_PGIDS = String(rec2.job.group.pgid);
    let res2;
    try {
      const p2 = cancelJob(sb.repo, rec2);
      store.removeJob(sb.repo, id);
      res2 = await p2;
    } finally {
      if (savedEnv === undefined) delete process.env.CC_PLUGIN_TEST_KILL_FAIL_PGIDS;
      else process.env.CC_PLUGIN_TEST_KILL_FAIL_PGIDS = savedEnv;
    }
    assert.equal(res2.ok, false);
    assert.equal(res2.cleaned, true);
    assert.equal(res2.status, 'cancelled', 'this call really wrote cancelled before the record vanished');
    assert.match(res2.error, /cleaned up concurrently/);
  } finally {
    sb.cleanup();
  }
});

test('7.1 a job started in one time zone is still running when status runs in another', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'across zones'], { env: sb.env({ fake: { holdFile: hold(sb) }, TZ: 'UTC', ...A }) });
    const id = r.json().id;
    await waitFor(() => sb.runs().length === 1, { what: 'claude started' });
    const s = sb.run(['status', id, '--json'], { env: sb.env({ TZ: 'Asia/Shanghai', ...A }) }).json();
    assert.equal(s.status, 'running');
    assert.equal(s.hasProcess, true);
    assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), false, 'no fallback verdict was written');
  } finally {
    sb.cleanup();
  }
});

test('7.1 a crashed job is ended at the time of its last evidence, not when somebody inspects it: resume picks the job that really finished last', async () => {
  const sb = makeSandbox();
  try {
    // A emits its result and lingers; its worker is then killed -9
    const a = bg(sb, 'A crashes after its result', { afterResultSleepMs: 1500 });
    await waitFor(() => eventsHave(sb, a, '"type":"result"'), { what: 'A result event' });
    process.kill(jobOf(sb, a).recorder.pid, 'SIGKILL');
    await waitFor(() => !isAlive(sb.runs()[0].pid), { what: 'A claude to exit' });
    await sleep(1100); // B must end later than A by more than the clock resolution
    const b = sb.run(['rescue', '--wait', '--json', 'B finishes normally'], { env: sb.env({ fake: {}, ...A }) }).json();
    assert.equal(b.status, 'completed');
    // nobody has looked at A yet: its fallback verdict is written only now, after B ended
    assert.equal(hasFinal(sb, a), false);
    const cand = sb.run(['resume-candidate', '--json'], { env: sb.env(A) }).json();
    assert.equal(cand.id, b.id, 'B ended last');
    const aFinal = sb.readJob(a, 'final.json');
    assert.equal(aFinal.status, 'completed');
    assert.ok(aFinal.endedAt < sb.readJob(b.id, 'final.json').endedAt, `A ended at ${aFinal.endedAt}, before B`);
  } finally {
    sb.cleanup();
  }
});


test('workspace status finds both threads and unmarked history, but stays in the current worktree', async () => {
  const sb = makeSandbox();
  try {
    const wt2 = path.join(sb.tmp, 'wt2');
    sb.git(['worktree', 'add', '-qb', 'other', wt2]);
    const other = sb.run(['rescue', '--wait', '--json', 'other worktree'], { cwd: wt2, env: sb.env(A) }).json().id;
    for (let i = 0; i < 11; i++) {
      const id = `seed-${i}`;
      const threadId = [A.CODEX_THREAD_ID, B.CODEX_THREAD_ID, undefined][i % 3];
      const stamp = new Date(Date.UTC(2026, 1, 1, 0, 0, i)).toISOString();
      store.createJobDir(sb.repo, id);
      store.writeJobRecord(sb.repo, id, {
        id, kind: 'review', threadId, startedAt: stamp, recorder: { pid: 999999, lstart: null }, group: null,
      });
      store.writeFinal(sb.repo, id, { status: 'completed', endedAt: stamp });
    }
    const living = bg(sb, 'cancel with remaining processes', { holdFile: hold(sb) }, B);
    const pgid = jobOf(sb, living).group.pgid;
    sb.run(['cancel', '--json', living], { env: sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pgid) }) });
    const list = (...flags) => sb.run(['status', '--json', ...flags], { env: sb.env(A) }).json();
    const own = list('--all');
    assert.equal(own.recent.length, 3);
    assert.equal(own.withProcesses.length, 0);
    const workspace = list('--workspace');
    assert.equal(workspace.recent.length, 8);
    assert.equal(workspace.withProcesses[0].id, living);
    assert.equal(workspace.withProcesses[0].threadId, B.CODEX_THREAD_ID);
    const all = list('--workspace', '--all');
    assert.equal(all.recent.length, 10);
    assert.deepEqual(new Set([all.latestFinished, ...all.recent].map((job) => job.threadId)), new Set(['thread-A', 'thread-B', null]));
    assert.match(all.text, /Thread: thread-A/);
    assert.match(all.text, /Thread: \(unmarked\)/);
    assert.doesNotMatch(all.text, new RegExp(other));
    const noThread = sb.run(['status', '--json', '--all']).json();
    assert.deepEqual(noThread.recent.map((job) => job.id), all.recent.map((job) => job.id));
    assert.equal(sb.run(['status', '--json', living], { env: sb.env(A) }).json().id, living);
    assert.equal(sb.run(['result', '--json', living], { env: sb.env(A) }).json().status, 'cancelled');
    assert.equal(sb.run(['cancel', '--json', living], { env: sb.env(A) }).status, 0);
    assert.equal(list('--all').recent.length, 3);
  } finally {
    sb.cleanup();
  }
});


test('background collection stays on the original id after timeout and a newer completion', async () => {
  const sb = makeSandbox();
  try {
    const release = hold(sb, 'release-original');
    const original = bg(sb, 'original', { holdFile: release, noResult: true, exitCode: 2, stderr: 'Original job failed.' });
    const first = sb.run(['status', '--json', original, '--wait', '--timeout-ms', '0'], { env: sb.env(A) }).json();
    assert.deepEqual([first.id, first.status, first.timedOut], [original, 'running', true]);

    const newer = sb.run(['rescue', '--json', '--wait', '--fresh', 'newer task'], { env: sb.env(A) }).json().id;
    assert.equal(sb.run(['result', '--json'], { env: sb.env(A) }).json().id, newer);
    const wait = sb.start(['status', '--json', original, '--wait'], { env: sb.env(A) });
    wait.child.kill('SIGTERM');
    assert.equal((await wait.done).signal, 'SIGTERM');
    assert.equal(sb.run(['status', '--json', original], { env: sb.env(A) }).json().status, 'running');

    fs.writeFileSync(release, '');
    const final = sb.run(['status', '--json', original, '--wait'], { env: sb.env(A) }).json();
    assert.deepEqual([final.id, final.status, final.timedOut], [original, 'failed', false]);
    const result = sb.run(['result', '--json', original], { env: sb.env(A) });
    assert.equal(result.status, 0);
    assert.equal(result.json().status, 'failed');
    assert.match(result.json().text, /Original job failed\./);
    assert.equal(sb.runs().length, 2);
    assert.equal(store.removeJob(sb.repo, original), true);
    const missing = sb.run(['result', '--json', original], { env: sb.env(A) });
    assert.equal(missing.status, 1);
    assert.match(missing.json().error, new RegExp(original));
    assert.equal(sb.run(['result', '--json', newer], { env: sb.env(A) }).json().status, 'completed');
  } finally {
    sb.cleanup();
  }
});

test('retrieving a cancelled result retains the recorded reason and the actual state', () => {
  const sb = makeSandbox();
  try {
    const id = bg(sb, 'cancel me', { holdFile: hold(sb) });
    assert.equal(sb.run(['cancel', '--json', id], { env: sb.env(A) }).status, 0);
    const terminal = sb.run(['result', '--json', id], { env: sb.env(A) });
    assert.equal(terminal.status, 0);
    assert.equal(terminal.json().status, 'cancelled');
    assert.match(terminal.json().text, /Cancelled by user\./);
  } finally {
    sb.cleanup();
  }
});
