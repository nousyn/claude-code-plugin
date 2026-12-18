import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import * as jobs from '../runtime/lib/jobs.mjs';
import { describeProcess } from '../runtime/lib/proc.mjs';
import * as store from '../runtime/lib/store.mjs';
import { isAlive, makeSandbox, root as pluginRoot, sleep, waitFor } from './helpers.mjs';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const iso = (i) => new Date(T0 + i * 1000).toISOString();

// Write a finished job directly through the storage API.
function seed(repo, i, { status = 'completed', group = null, threadId = null, kind = 'rescue' } = {}) {
  const id = `seed-${String(i).padStart(3, '0')}`;
  store.createJobDir(repo, id);
  store.writeJobRecord(repo, id, { id, kind, startedAt: iso(i), threadId, summary: `seed ${i}`, recorder: { pid: 999999, lstart: 'Mon Jan  1 00:00:00 2001' }, group });
  if (status) store.writeFinal(repo, id, { status, endedAt: iso(i + 0.5) });
  return id;
}

test('2.1 state dir is created once, ignores itself, and is per worktree', () => {
  const sb = makeSandbox();
  try {
    const out = sb.run(['rescue', '--wait', '--json', 'task one']);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(fs.readFileSync(path.join(sb.stateDir(), '.gitignore'), 'utf8'), '*\n');
    assert.equal(sb.git(['status', '--porcelain', '--untracked-files=all']), '');

    const second = path.join(sb.tmp, 'wt2');
    sb.git(['worktree', 'add', '-q', '-b', 'other', second]);
    const out2 = sb.run(['rescue', '--wait', '--json', 'task two'], { cwd: second });
    assert.equal(out2.status, 0, out2.stderr);
    assert.equal(sb.jobIds().length, 1);
    assert.equal(sb.jobIds(second).length, 1);
    assert.notEqual(sb.jobIds()[0], sb.jobIds(second)[0]);
    assert.equal(sb.git(['status', '--porcelain', '--untracked-files=all'], second), '');
  } finally {
    sb.cleanup();
  }
});

test('2.2 a truncated job.json is skipped, other jobs are still listed', () => {
  const sb = makeSandbox();
  try {
    const a = seed(sb.repo, 1);
    const b = seed(sb.repo, 2);
    fs.writeFileSync(sb.jobFile(a, 'job.json'), '{"id": "seed-001", "kind": "res');
    const ids = store.listJobs(sb.repo).map((r) => r.id);
    assert.deepEqual(ids, [b]);
    const status = sb.run(['status', '--json']).json();
    assert.equal(status.latestFinished.id, b);
    assert.ok(fs.existsSync(sb.jobFile(a, 'job.json')), 'the broken record is not deleted');
  } finally {
    sb.cleanup();
  }
});

test('2.2 retention: the 51st finished job without a process evicts the oldest', () => {
  const sb = makeSandbox();
  try {
    for (let i = 0; i < 51; i++) seed(sb.repo, i);
    assert.equal(sb.jobIds().length, 51);
    store.writeFileOnce(sb.repo, 'seed-000', 'review-input.txt', 'staged patch');
    assert.ok(store.getJob(sb.repo, 'seed-001'), 'legacy records need no review input');
    jobs.retention(sb.repo);
    assert.equal(sb.jobIds().length, 50);
    assert.ok(!sb.jobIds().includes('seed-000'));
    assert.equal(fs.existsSync(sb.jobFile('seed-000', 'review-input.txt')), false);
    const trash = path.join(sb.stateDir(), 'trash');
    assert.deepEqual(fs.existsSync(trash) ? fs.readdirSync(trash).filter((n) => n.startsWith('seed-000')) : [], [], 'removeJob renames to <id>-<random>, so match by prefix');
  } finally {
    sb.cleanup();
  }
});

test('2.2 retention: jobs that still have processes are kept and not counted', async () => {
  const sb = makeSandbox();
  const sleeper = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  sleeper.unref();
  try {
    const proc = describeProcess(sleeper.pid);
    const oldest = seed(sb.repo, 0, { group: { pgid: proc.pid, lstart: proc.lstart } });
    for (let i = 1; i <= 50; i++) seed(sb.repo, i);
    jobs.retention(sb.repo);
    assert.equal(sb.jobIds().length, 51, '50 counted + 1 with a process: nothing evicted');
    seed(sb.repo, 51);
    jobs.retention(sb.repo);
    const ids = sb.jobIds();
    assert.ok(ids.includes(oldest), 'the one with a process stays');
    assert.ok(!ids.includes('seed-001'), 'oldest job without a process is evicted');
    assert.equal(ids.length, 51);
  } finally {
    process.kill(-sleeper.pid, 'SIGKILL');
    sb.cleanup();
  }
});

test('2.2 retention with a real background worker: eviction happens at the next check', async () => {
  const sb = makeSandbox();
  try {
    for (let i = 0; i < 50; i++) seed(sb.repo, i);
    const started = sb.run(['rescue', '--background', '--json', 'fifty-first'], { env: sb.env({ fake: { sleepMs: 200 } }) });
    assert.equal(started.status, 0, started.stderr);
    const id = started.json().id;
    await waitFor(() => fs.existsSync(sb.jobFile(id, 'final.json')), { what: 'worker final state' });
    const job = sb.readJob(id, 'job.json');
    await waitFor(() => !isAlive(job.recorder.pid), { what: 'worker exit' });
    assert.equal(sb.jobIds().length, 51, 'not yet counted while the worker was alive at creation time');
    assert.ok(sb.jobIds().includes('seed-000'));
    sb.run(['status', '--json']);
    assert.equal(sb.jobIds().length, 50);
    assert.ok(!sb.jobIds().includes('seed-000'));
    assert.ok(sb.jobIds().includes(id));
  } finally {
    sb.cleanup();
  }
});

// --- 2.3: a final state can be created exactly once -------------------------------

test('2.3 link(2) refuses to replace an existing final.json (EEXIST)', () => {
  const sb = makeSandbox();
  try {
    const id = seed(sb.repo, 1, { status: null });
    assert.deepEqual(store.writeFinal(sb.repo, id, { status: 'completed', endedAt: iso(9) }), { ok: true });
    assert.deepEqual(store.writeFinal(sb.repo, id, { status: 'cancelled', endedAt: iso(10) }), { ok: false, reason: 'exists' });
    assert.equal(store.readFinal(sb.repo, id).status, 'completed');
    assert.deepEqual(fs.readdirSync(path.dirname(sb.jobFile(id, 'x'))).sort(), ['final.json', 'job.json']);
    store.removeJob(sb.repo, id);
    assert.deepEqual(store.writeFinal(sb.repo, id, { status: 'failed', endedAt: iso(11) }), { ok: false, reason: 'gone' });
    assert.equal(fs.existsSync(store.jobDir(sb.repo, id)), false, 'a late writer never recreates the directory');
  } finally {
    sb.cleanup();
  }
});

// Start a foreground companion that pauses just before it creates final.json.
async function pausedForeground(sb) {
  const gate = path.join(sb.tmp, 'gate');
  const run = sb.start(['rescue', '--wait', '--json', 'held task'], { env: sb.env({ CC_PLUGIN_TEST_HOLD_FINAL: gate }) });
  await waitFor(() => fs.readdirSync(sb.tmp).some((f) => f.startsWith('gate.waiting-')), { what: 'writer paused before link' });
  const id = sb.jobIds()[0];
  return { run, id, release: () => fs.writeFileSync(gate, '') };
}

test('2.3 writer first: its completed state sticks, a later cancel changes nothing', async () => {
  const sb = makeSandbox();
  try {
    const { run, id, release } = await pausedForeground(sb);
    release();
    const out = await run.done;
    assert.equal(out.status, 0);
    assert.equal(out.json().status, 'completed');
    const cancel = sb.run(['cancel', id]);
    assert.notEqual(cancel.status, 0);
    assert.equal(sb.readJob(id, 'final.json').status, 'completed');
  } finally {
    sb.cleanup();
  }
});

test('2.3 cancel first: the paused writer fails with EEXIST and reports cancelled', async () => {
  const sb = makeSandbox();
  try {
    const { run, id, release } = await pausedForeground(sb);
    const cancel = sb.run(['cancel', id, '--json']);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    assert.equal(sb.readJob(id, 'final.json').status, 'cancelled');
    release();
    const out = await run.done;
    assert.notEqual(out.status, 0);
    assert.equal(out.stderr, '');
    assert.equal(out.json().status, 'cancelled');
    assert.equal(sb.readJob(id, 'final.json').status, 'cancelled');
  } finally {
    sb.cleanup();
  }
});

test('2.3 delete first: the paused writer fails with ENOENT, nothing is recreated', async () => {
  const sb = makeSandbox();
  try {
    const { run, id, release } = await pausedForeground(sb);
    store.removeJob(sb.repo, id);
    release();
    const out = await run.done;
    assert.notEqual(out.status, 0);
    assert.match(out.json().error, /cleaned up/);
    assert.equal(fs.existsSync(store.jobDir(sb.repo, id)), false);
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});

test('2.3 four simultaneous writers: exactly one wins and final.json is intact', async () => {
  const sb = makeSandbox();
  try {
    const id = seed(sb.repo, 1, { status: null });
    const gate = path.join(sb.tmp, 'gate4');
    const storeUrl = new URL('../runtime/lib/store.mjs', import.meta.url).href;
    const script = `import * as s from ${JSON.stringify(storeUrl)};
      const r = s.writeFinal(${JSON.stringify(sb.repo)}, ${JSON.stringify(id)}, { status: process.argv[1], endedAt: new Date().toISOString(), pad: 'x'.repeat(100000) });
      console.log(JSON.stringify({ who: process.argv[1], ...r }));`;
    const writers = ['recorder', 'cancelled', 'fallback-1', 'fallback-2'].map(
      (who) =>
        new Promise((resolve) => {
          const c = spawn(process.execPath, ['--input-type=module', '-e', script, who], { env: { ...process.env, CC_PLUGIN_TEST_HOLD_FINAL: gate } });
          let out = '';
          c.stdout.on('data', (d) => (out += d));
          c.on('close', () => resolve(JSON.parse(out)));
        }),
    );
    await waitFor(() => fs.readdirSync(sb.tmp).filter((f) => f.startsWith('gate4.waiting-')).length === 4, { what: 'all four paused' });
    fs.writeFileSync(gate, '');
    const results = await Promise.all(writers);
    const winners = results.filter((r) => r.ok);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.ok(results.filter((r) => !r.ok).every((r) => r.reason === 'exists'));
    const final = store.readFinal(sb.repo, id);
    assert.equal(final.status, winners[0].who);
    assert.equal(final.pad.length, 100000);
  } finally {
    sb.cleanup();
  }
});

// --- 2.4 ------------------------------------------------------------------------

test('2.4 concurrent create/finish across processes never loses a record', async () => {
  const sb = makeSandbox();
  try {
    const storeUrl = new URL('../runtime/lib/store.mjs', import.meta.url).href;
    const script = `import * as s from ${JSON.stringify(storeUrl)};
      const [repo, tag] = process.argv.slice(1);
      for (let i = 0; i < 15; i++) {
        const id = 'c-' + tag + '-' + i;
        s.createJobDir(repo, id);
        s.writeJobRecord(repo, id, { id, kind: 'rescue', startedAt: new Date().toISOString(), recorder: { pid: 999999, lstart: 'Mon Jan  1 00:00:00 2001' }, group: null });
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        s.writeFinal(repo, id, { status: 'completed', endedAt: new Date().toISOString() });
      }`;
    const workers = Array.from({ length: 6 }, (_, k) =>
      new Promise((resolve) => spawn(process.execPath, ['--input-type=module', '-e', script, sb.repo, String(k)], { stdio: 'inherit' }).on('close', resolve)),
    );
    const seen = new Set();
    let finished = false;
    Promise.all(workers).then(() => (finished = true));
    while (!finished) {
      const now = new Set(store.listJobs(sb.repo).map((r) => r.id));
      for (const id of seen) assert.ok(now.has(id), `${id} disappeared while others were writing`);
      for (const id of now) seen.add(id);
      await sleep(2);
    }
    const all = store.listJobs(sb.repo);
    assert.equal(all.length, 90);
    assert.ok(all.every((r) => r.final && r.final.status === 'completed'));
  } finally {
    sb.cleanup();
  }
});

// --- 2.5 ------------------------------------------------------------------------

test('2.5 forSession filters by the given thread id and does nothing without one', () => {
  const recs = [{ id: 'a', job: { threadId: 'A' } }, { id: 'b', job: { threadId: 'B' } }, { id: 'c', job: { threadId: null } }];
  assert.deepEqual(store.forSession(recs, 'A').map((r) => r.id), ['a']);
  assert.deepEqual(store.forSession(recs, 'B').map((r) => r.id), ['b']);
  assert.deepEqual(store.forSession(recs, null).map((r) => r.id), ['a', 'b', 'c']);
  assert.deepEqual(store.forSession(recs, '').map((r) => r.id), ['a', 'b', 'c']);
});

test('2.5 jobs are tagged with CODEX_THREAD_ID and status is session-scoped', () => {
  const sb = makeSandbox();
  try {
    sb.run(['rescue', '--wait', '--json', 'from A'], { env: sb.env({ CODEX_THREAD_ID: 'thread-A' }) });
    sb.run(['rescue', '--wait', '--json', 'from B'], { env: sb.env({ CODEX_THREAD_ID: 'thread-B' }) });
    const jobsOnDisk = store.listJobs(sb.repo);
    assert.deepEqual(jobsOnDisk.map((r) => r.job.threadId).sort(), ['thread-A', 'thread-B']);
    const a = sb.run(['status', '--json'], { env: sb.env({ CODEX_THREAD_ID: 'thread-A' }) }).json();
    assert.equal(a.latestFinished.summary, 'from A');
    assert.equal(a.recent.length, 0);
    const bId = jobsOnDisk.find((r) => r.job.threadId === 'thread-B').id;
    const viaId = sb.run(['result', bId, '--json'], { env: sb.env({ CODEX_THREAD_ID: 'thread-A' }) });
    assert.equal(viaId.status, 0);
    assert.equal(viaId.json().id, bId);
    const all = sb.run(['status', '--json']).json();
    assert.equal(1 + all.recent.length, 2, 'without the variable nothing is filtered');
  } finally {
    sb.cleanup();
  }
});

test('2.1 an empty or truncated .cc-plugin/.gitignore (interrupted write) is repaired atomically', () => {
  const sb = makeSandbox();
  try {
    for (const leftover of ['', '*']) {
      fs.rmSync(sb.stateDir(), { recursive: true, force: true });
      fs.mkdirSync(sb.stateDir());
      fs.writeFileSync(path.join(sb.stateDir(), '.gitignore'), leftover);
      const r = sb.run(['rescue', '--wait', '--json', 'creates a job']);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(fs.readFileSync(path.join(sb.stateDir(), '.gitignore'), 'utf8'), '*\n', JSON.stringify(leftover));
      assert.equal(sb.git(['status', '--porcelain', '--untracked-files=all']), '', 'job files are invisible to git');
      assert.deepEqual(fs.readdirSync(sb.stateDir()).filter((n) => n.includes('.tmp-')), [], 'no temp file left behind');
    }
  } finally {
    sb.cleanup();
  }
});

test('5 status <id> never runs retention: the oldest of 51 prunable records is still returned and nothing is deleted', () => {
  const sb = makeSandbox();
  try {
    for (let i = 0; i < 51; i++) seed(sb.repo, i);
    const r = sb.run(['status', 'seed-000', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json().id, 'seed-000');
    assert.equal(sb.jobIds().length, 51);
    sb.run(['status', '--json']); // the list view does prune
    assert.equal(sb.jobIds().length, 50);
  } finally {
    sb.cleanup();
  }
});

test('fixed review input stays inside the task and never overwrites a linked target', () => {
  const sb = makeSandbox();
  try {
    const id = seed(sb.repo, 1, { kind: 'review' });
    const material = sb.jobFile(id, 'review-input.txt');
    const outside = path.join(sb.tmp, 'outside');
    fs.writeFileSync(outside, 'untouched');
    fs.symlinkSync(outside, material);
    assert.throws(() => store.writeFileOnce(sb.repo, id, 'review-input.txt', 'replacement'));
    assert.throws(() => store.writeFileOnce(sb.repo, id, '../../../outside', 'escape'), /Invalid task file/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
  } finally {
    sb.cleanup();
  }
});


test('streamed review material is published once and partial captures are removed', async () => {
  const sb = makeSandbox();
  try {
    const id = seed(sb.repo, 1, { kind: 'review' });
    const name = store.REVIEW_INPUT_FILE;
    const write = (capture) => store.writeReviewInput(sb.repo, id, capture);
    await assert.rejects(write(async (fd) => {
      fs.writeFileSync(fd, 'partial');
      assert.equal(fs.existsSync(sb.jobFile(id, name)), false);
      throw new Error('capture went away');
    }), /capture went away/);
    assert.equal(fs.existsSync(sb.jobFile(id, name)), false);
    assert.ok(!fs.readdirSync(store.jobDir(sb.repo, id)).some((file) => file.startsWith(name)));

    await write((fd) => fs.writeFileSync(fd, 'complete'));
    await assert.rejects(write((fd) => fs.writeFileSync(fd, 'replacement')), { code: 'EEXIST' });
    assert.equal(store.readJobFile(sb.repo, id, name), 'complete');
  } finally {
    sb.cleanup();
  }
});


test('interrupted capture maintenance preserves legacy, invalid and newly registered directories', async () => {
  const sb = makeSandbox();
  const readdir = fs.readdirSync;
  try {
    const exited = spawn(process.execPath, ['-e', '']);
    const recorder = { pid: exited.pid, lstart: null };
    await new Promise((resolve) => exited.once('close', resolve));

    const write = (id, owner = recorder) => {
      store.createJobDir(sb.repo, id, owner);
      fs.writeFileSync(sb.jobFile(id, store.REVIEW_INPUT_FILE), 'fixed review material');
    };
    write('legacy', null);
    write('invalid');
    fs.writeFileSync(sb.jobFile('invalid', 'review-capture.json'), 'wrong JSON');
    write('unrelated');
    fs.writeFileSync(sb.jobFile('unrelated', 'unrelated.txt'), 'leave this');
    write('linked');
    fs.unlinkSync(sb.jobFile('linked', store.REVIEW_INPUT_FILE));
    fs.symlinkSync(sb.jobFile('legacy', store.REVIEW_INPUT_FILE), sb.jobFile('linked', store.REVIEW_INPUT_FILE));
    write('registering');
    write('abandoned');

    const registration = store.jobDir(sb.repo, 'registering');
    let registered = false;
    fs.readdirSync = (dir, ...args) => {
      const snapshot = readdir(dir, ...args);
      if (dir === registration && !registered) {
        // Maintenance is deciding from a listing taken before publication.
        store.writeJobRecord(sb.repo, 'registering', { id: 'registering', kind: 'review', recorder, group: null });
        registered = true;
      }
      return snapshot;
    };
    assert.deepEqual(store.pruneFinished(sb.repo, () => false, 0), ['abandoned']);
    assert.ok(registered);
    assert.equal(store.getJob(sb.repo, 'registering')?.job.kind, 'review');
    assert.deepEqual(sb.jobIds().sort(), ['invalid', 'legacy', 'linked', 'registering', 'unrelated']);
  } finally {
    fs.readdirSync = readdir;
    sb.cleanup();
  }
});
