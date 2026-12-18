import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { describeProcess, killGroup, ownsGroup, recorderAlive, signalGroup } from '../runtime/lib/proc.mjs';
import { cancelJob, inspect } from '../runtime/lib/jobs.mjs';
import * as store from '../runtime/lib/store.mjs';
import { isAlive, makeSandbox, waitFor } from './helpers.mjs';

// Record every process.kill call. Calls that could hit our own group (0) or everything (-1) or init (1) are never forwarded.
function stubKill() {
  const real = process.kill;
  const calls = [];
  process.kill = (pid, sig) => {
    calls.push([pid, sig]);
    if (Math.abs(pid) <= 1) throw Object.assign(new Error('blocked by test'), { code: 'EPERM' });
    return real.call(process, pid, sig);
  };
  return { calls, restore: () => (process.kill = real) };
}

test('a process-group id of 0, 1 or below is never owned and never signalled', async () => {
  const stub = stubKill();
  try {
    for (const pgid of [0, 1, -5, -1, 1.5, NaN, '123']) {
      const group = { pgid, lstart: null };
      assert.equal(ownsGroup(group), false, String(pgid));
      assert.equal(signalGroup(group, 'SIGTERM'), false, String(pgid));
      assert.equal(await killGroup(group), false, `killGroup reports the malformed record: ${pgid}`);
    }
    assert.deepEqual(stub.calls, [], 'process.kill was not even probed');
    assert.equal(await killGroup(null), true, 'no group at all means nothing to kill');
    assert.equal(await killGroup(undefined), true);
    for (const bad of [0, false, '']) assert.equal(await killGroup(bad), false, `falsy but present value ${JSON.stringify(bad)} is a malformed group`);
  } finally {
    stub.restore();
  }
});

test('cancel on a record with a bad process group sends no signal and reports the failure', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'holds'], { env: sb.env({ fake: { holdFile: `${sb.tmp}/hold` } }) });
    const real = store.listJobs(sb.repo).find((x) => x.id === r.json().id);
    for (const pgid of [0, 1, -5]) {
      const rec = { ...real, final: null, job: { ...real.job, group: { pgid, lstart: null } } };
      const stub = stubKill();
      let res;
      try {
        res = await cancelJob(sb.repo, rec);
      } finally {
        stub.restore();
      }
      assert.equal(res.ok, false, `pgid ${pgid}`);
      assert.match(res.error, /Could not terminate/);
      assert.ok(stub.calls.every(([pid, sig]) => pid > 1 && sig === 0), `only liveness probes of positive pids: ${JSON.stringify(stub.calls)}`);
      fsRemoveFinal(sb, real.id);
    }
  } finally {
    sb.cleanup();
  }
});

function fsRemoveFinal(sb, id) {
  // each iteration starts from a job without a recorded final state
  fs.rmSync(sb.jobFile(id, 'final.json'), { force: true });
}

test('the foreground signal path (signalGroup) signals only a group whose recorded start time matches', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  child.unref();
  try {
    const good = describeProcess(child.pid);
    const stale = { pgid: child.pid, lstart: 'Mon Jan 1 00:00:00 2001' };
    const stub = stubKill();
    try {
      assert.equal(signalGroup({ pgid: good.pid, lstart: stale.lstart }, 'SIGTERM'), false);
      assert.deepEqual(stub.calls.filter(([, sig]) => sig === 'SIGTERM'), [], 'no signal for a mismatching start time');
      assert.ok(isAlive(child.pid));
      assert.equal(signalGroup({ pgid: good.pid, lstart: good.lstart }, 'SIGTERM'), true);
      assert.deepEqual(stub.calls.filter(([, sig]) => sig === 'SIGTERM'), [[-child.pid, 'SIGTERM']]);
    } finally {
      stub.restore();
    }
    await waitFor(() => !isAlive(child.pid), { what: 'the owned group to receive SIGTERM' });
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

// PATH with a `ps` that always fails, in front of the real one, for the duration of `fn`.
async function withBrokenPs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ps-'));
  fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a recorder whose start time cannot be read is not declared dead; a definite mismatch or a missing pid is', async () => {
  const stale = { pid: process.pid, lstart: 'Mon Jan 1 00:00:00 2001' };
  assert.equal(recorderAlive(describeProcess(process.pid)), true);
  assert.equal(recorderAlive(stale), false, 'start time readable and different: pid reuse');
  assert.equal(recorderAlive({ pid: 2 ** 22 + 12345, lstart: 'x' }), false, 'pid does not exist');
  assert.equal(recorderAlive({ pid: process.pid, lstart: null }), true, 'nothing recorded to compare with');
  await withBrokenPs(() => assert.equal(recorderAlive(stale), true, 'ps fails: unconfirmed, so alive'));
});

test('inspect does not write a fallback verdict while the recorder cannot be verified', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'holds'], { env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'hold') } }) });
    const id = r.json().id;
    await waitFor(() => sb.runs().length === 1, { what: 'claude started' });
    const real = store.listJobs(sb.repo).find((x) => x.id === id);
    // no group to fall back on, and a recorder start time that does not match the live worker
    const rec = { ...real, final: null, job: { ...real.job, group: null, recorder: { ...real.job.recorder, lstart: 'Mon Jan 1 00:00:00 2001' } } };
    await withBrokenPs(() => {
      const info = inspect(sb.repo, rec);
      assert.equal(info.status, 'running');
      assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), false, 'no final state was written');
    });
    // control: with a working ps the mismatch is a definite death and the fallback verdict is written
    const info = inspect(sb.repo, rec);
    assert.notEqual(info.status, 'running');
    assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), true);
  } finally {
    sb.cleanup();
  }
});
