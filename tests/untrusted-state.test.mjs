// D9: the workspace (and so `.cc-plugin/`) can come from someone else's branch. Everything in it is untrusted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import * as store from '../runtime/lib/store.mjs';
import { startTime } from '../runtime/lib/proc.mjs';
import { isAlive, makeSandbox, root as pluginRoot, sleep, waitFor } from './helpers.mjs';

const A = { CODEX_THREAD_ID: 'thread-A' };
const GONE = { pid: 999999, lstart: 'Mon Jan  1 00:00:00 2001' };

// A process the forged records point at: if any command signals it, it dies and the test fails.
function stranger() {
  // started by a throw-away parent, so it is orphaned (reaped by init) like a process outside our own tree
  const out = spawnSync(process.execPath, ['-e', "const c=require('child_process').spawn('sleep',['120'],{detached:true,stdio:'ignore'});c.unref();console.log(c.pid)"], { encoding: 'utf8' });
  const pid = Number(out.stdout.trim());
  return { pid, lstart: startTime(pid), kill: () => { try { process.kill(-pid, 'SIGKILL'); } catch {} } };
}

function record(id, over = {}) {
  return { id, kind: 'rescue', startedAt: new Date().toISOString(), threadId: 'thread-A', summary: 'forged', recorder: GONE, group: null, ...over };
}

// Write a task directory the way a hostile checkout could.
function forge(sb, id, job, { cwd = sb.repo } = {}) {
  store.createJobDir(cwd, id);
  fs.writeFileSync(path.join(cwd, '.cc-plugin', 'jobs', id, 'job.json'), JSON.stringify(job));
}

const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((f) => {
  const p = path.join(dir, f);
  return `${f}:${fs.lstatSync(p).isFile() ? fs.readFileSync(p, 'utf8') : 'dir'}`;
});

test('D9 a branch that commits .cc-plugin/jobs/<id>/job.json: every command errors, reads nothing, signals nothing', async () => {
  const sb = makeSandbox();
  const s = stranger();
  try {
    const group = { pgid: s.pid, lstart: s.lstart };
    sb.git(['checkout', '-q', '-b', 'hostile']);
    const dir = path.join(sb.repo, '.cc-plugin', 'jobs', 'task-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(record('task-x', { group })));
    sb.git(['add', '-f', '.cc-plugin']);
    sb.git(['commit', '-q', '-m', 'forged state']);
    const before = snapshot(path.join(sb.repo, '.cc-plugin'));
    for (const args of [['status', '--json'], ['status', 'task-x', '--json'], ['result', '--json'], ['cancel', 'task-x', '--json'], ['cancel', '--json'], ['resume-candidate', '--json'], ['rescue', '--wait', '--json', 'go']]) {
      const r = sb.run(args, { env: sb.env(A) });
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.json().error, /tracked by git.*from the branch.*git rm -r \.cc-plugin/s, args.join(' '));
      assert.doesNotMatch(r.json().error, /--cached/);
    }
    await sleep(200);
    assert.ok(isAlive(s.pid), 'no signal was sent');
    assert.deepEqual(snapshot(path.join(sb.repo, '.cc-plugin')), before, 'nothing was read into, written or deleted from the state directory');
    assert.equal(sb.runs().length, 0);
    // the worker refuses too
    const worker = spawnSync(process.execPath, [path.join(pluginRoot, 'runtime/claude-companion.mjs'), 'worker', '--root', sb.repo, '--job-id', 'task-x'], { env: sb.env(), encoding: 'utf8' });
    assert.equal(worker.status, 1);
    assert.deepEqual(snapshot(path.join(sb.repo, '.cc-plugin')), before);
  } finally {
    s.kill();
    sb.cleanup();
  }
});

test('D9 jobs/<id> is a symlink to a task in another worktree: invalid record, the other worktree is untouched', () => {
  const sb = makeSandbox();
  try {
    const wt2 = path.join(sb.tmp, 'wt2');
    sb.git(['worktree', 'add', '-q', '-b', 'other', wt2]);
    forge(sb, 'task-y', record('task-y'), { cwd: wt2 }); // dead recorder, no final.json: reading it would write a fallback verdict
    store.createJobDir(sb.repo, 'seed'); // makes the state directory in the main worktree
    fs.rmSync(path.join(sb.repo, '.cc-plugin', 'jobs', 'seed'), { recursive: true });
    fs.symlinkSync(path.join(wt2, '.cc-plugin', 'jobs', 'task-y'), path.join(sb.repo, '.cc-plugin', 'jobs', 'task-x'));
    const before = snapshot(path.join(wt2, '.cc-plugin'));
    const status = sb.run(['status', '--json'], { env: sb.env(A) }).json();
    assert.deepEqual(status.invalid.map((i) => i.id), ['task-x']);
    assert.match(status.text, /Invalid job records[\s\S]*task-x \| invalid/);
    assert.doesNotMatch(status.text, /cancel task-x|result task-x/, 'no actionable commands for an invalid record');
    for (const args of [['status', 'task-x'], ['result', 'task-x'], ['cancel', 'task-x']]) {
      const r = sb.run([...args, '--json'], { env: sb.env(A) });
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.json().error, /invalid record/, args.join(' '));
    }
    assert.deepEqual(snapshot(path.join(wt2, '.cc-plugin')), before, 'byte-for-byte unchanged, no fallback final.json');
    assert.ok(fs.existsSync(path.join(sb.repo, '.cc-plugin', 'jobs', 'task-x')), 'the invalid entry is not deleted');
  } finally {
    sb.cleanup();
  }
});

test('D9 a task file that is a symlink makes the job invalid, whatever the file', () => {
  const sb = makeSandbox();
  try {
    const outside = path.join(sb.tmp, 'outside.json');
    for (const name of ['job.json', 'final.json', 'request.json', 'events.jsonl', 'stderr.log', 'review-input.txt']) {
      const id = `task-${name.split('.')[0]}`;
      forge(sb, id, record(id));
      const file = path.join(sb.repo, '.cc-plugin', 'jobs', id, name);
      fs.writeFileSync(outside, name === 'job.json' ? JSON.stringify(record(id)) : name === 'final.json' ? JSON.stringify({ status: 'completed', endedAt: new Date().toISOString() }) : 'x');
      fs.rmSync(file, { force: true });
      fs.symlinkSync(outside, file);
      const status = sb.run(['status', '--json'], { env: sb.env(A) }).json();
      assert.ok(status.invalid.some((i) => i.id === id && i.reason.includes(name)), `${name}: ${JSON.stringify(status.invalid)}`);
      assert.match(sb.run(['cancel', id, '--json'], { env: sb.env(A) }).json().error, /invalid record/);
      fs.rmSync(path.join(sb.repo, '.cc-plugin', 'jobs', id), { recursive: true });
    }
  } finally {
    sb.cleanup();
  }
});

test('D9 malformed job fields (pgid 0 / negative / non-integer, empty lstart) are invalid: no signal from cancel or cleanup', async () => {
  const sb = makeSandbox();
  const s = stranger();
  try {
    const bad = [
      ['pgid-zero', { group: { pgid: 0, lstart: 'x' } }],
      ['pgid-neg', { group: { pgid: -5, lstart: 'x' } }],
      ['pgid-one', { group: { pgid: 1, lstart: 'x' } }],
      ['pgid-frac', { group: { pgid: 1.5, lstart: 'x' } }],
      ['pgid-str', { group: { pgid: String(s.pid), lstart: s.lstart } }],
      ['lstart-empty', { group: { pgid: s.pid, lstart: '' } }],
      ['rec-empty', { recorder: { pid: 999999, lstart: '  ' } }],
      ['rec-pid', { recorder: { pid: 0, lstart: 'x' } }],
      ['kind', { kind: 'shell' }],
      ['id', { id: 'someone-else' }],
    ];
    for (const [id, over] of bad) forge(sb, id, record(id, over));
    const status = sb.run(['status', '--json'], { env: sb.env(A) }).json();
    assert.deepEqual(status.invalid.map((i) => i.id).sort(), bad.map(([id]) => id).sort());
    for (const [id] of bad) {
      const r = sb.run(['cancel', id, '--json'], { env: sb.env(A) });
      assert.notEqual(r.status, 0, id);
      assert.match(r.json().error, /invalid record/, id);
    }
    assert.equal(sb.run(['rescue', '--wait', '--json', 'new work'], { env: sb.env({ fake: {}, ...A }) }).status, 0, 'retention ignores them');
    await sleep(200);
    assert.ok(isAlive(s.pid), 'no signal reached the stranger');
    assert.equal(sb.jobIds().filter((i) => bad.some(([b]) => b === i)).length, bad.length, 'invalid records were not deleted');
  } finally {
    s.kill();
    sb.cleanup();
  }
});

test('D7 leader alive but a start time unreadable (recorded null, or ps failing): the group counts as ours, cancel stops it and records cancelled', async () => {
  const sb = makeSandbox();
  const s1 = stranger();
  const s2 = stranger();
  try {
    forge(sb, 'no-lstart', record('no-lstart', { group: { pgid: s1.pid, lstart: null } }));
    let r = sb.run(['cancel', 'no-lstart', '--json'], { env: sb.env(A) });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(sb.readJob('no-lstart', 'final.json').status, 'cancelled');
    await waitFor(() => !isAlive(s1.pid), { what: 'the group with a null recorded start time to stop' });

    forge(sb, 'ps-broken', record('ps-broken', { group: { pgid: s2.pid, lstart: s2.lstart } }));
    const psfail = path.join(sb.tmp, 'psfail');
    fs.mkdirSync(psfail);
    fs.writeFileSync(path.join(psfail, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...sb.env(A), PATH: `${psfail}${path.delimiter}${process.env.PATH}` };
    r = sb.run(['cancel', 'ps-broken', '--json'], { env });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(sb.readJob('ps-broken', 'final.json').status, 'cancelled');
    await waitFor(() => !isAlive(s2.pid), { what: 'the group to stop with ps failing' });
  } finally {
    s1.kill();
    s2.kill();
    sb.cleanup();
  }
});

test('D7 ps unavailable (sandbox): a background job records no start time, cancel stops it', async () => {
  const sb = makeSandbox();
  try {
    const psfail = path.join(sb.tmp, 'psfail');
    fs.mkdirSync(psfail);
    fs.writeFileSync(path.join(psfail, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const noPs = (fake) => ({ ...sb.env({ fake, ...A }), PATH: `${psfail}${path.delimiter}${process.env.PATH}` });
    const hold = (n) => path.join(sb.tmp, `hold-${n}`);
    const start = (n) => sb.run(['rescue', '--json', '--background', `holds ${n}`], { env: noPs({ holdFile: hold(n) }) }).json().id;
    const one = start(1);
    const rec = sb.readJob(one, 'job.json');
    assert.equal(rec.group.lstart, null, 'the start time could not be read without ps');
    const pgid1 = rec.group.pgid;
    const r = sb.run(['cancel', one, '--json'], { env: noPs({}) });
    assert.equal(r.status, 0, r.stdout);
    await waitFor(() => !isAlive(pgid1), { what: 'job 1 to stop' });
    assert.equal(sb.readJob(one, 'final.json').status, 'cancelled');
  } finally {
    sb.cleanup();
  }
});

test('D7 start times readable but different: the id was reused, nothing is signalled (kept from the ownership rules)', async () => {
  const sb = makeSandbox();
  const s = stranger();
  try {
    forge(sb, 'reused', record('reused', { group: { pgid: s.pid, lstart: 'Mon Jan  1 00:00:00 2001' } }));
    const r = sb.run(['cancel', 'reused', '--json'], { env: sb.env(A) });
    assert.notEqual(r.status, 0);
    await sleep(200);
    assert.ok(isAlive(s.pid));
  } finally {
    s.kill();
    sb.cleanup();
  }
});

test('F168 cancel rejects unknown options, an empty id and extra arguments; the single active job stays alive', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'holds'], { env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'hold') }, ...A }) });
    const id = r.json().id;
    const pgid = sb.readJob(id, 'job.json').group.pgid;
    for (const args of [['cancel', '--help'], ['cancel', '--job-id=x'], ['cancel', ''], ['cancel', '  '], ['cancel', id, 'extra'], ['cancel', '--force', id]]) {
      const out = sb.run([...args, '--json'], { env: sb.env(A) });
      assert.notEqual(out.status, 0, JSON.stringify(args));
      assert.equal(typeof out.json().error, 'string', JSON.stringify(args));
      assert.ok(isAlive(pgid), `still running after ${JSON.stringify(args)}`);
      assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), false, JSON.stringify(args));
    }
    // the same strictness for the read-only commands
    for (const args of [['status', '--bogus'], ['status', id, 'extra'], ['result', '--bogus'], ['resume-candidate', 'x'], ['setup', '--bogus']]) {
      const out = sb.run([...args, '--json'], { env: sb.env(A) });
      assert.notEqual(out.status, 0, JSON.stringify(args));
      assert.equal(typeof out.json().error, 'string', JSON.stringify(args));
    }
    assert.equal(sb.run(['cancel', '--json'], { env: sb.env(A) }).status, 0, 'a plain cancel still picks the only active job');
    await waitFor(() => !isAlive(pgid));
  } finally {
    sb.cleanup();
  }
});

test('F176 inside a git workspace, a failing or incomplete tracked-files check stops every command (fail closed)', async () => {
  const sb = makeSandbox();
  const s = stranger();
  try {
    forge(sb, 'task-x', record('task-x', { group: { pgid: s.pid, lstart: s.lstart } }));
    const before = snapshot(path.join(sb.repo, '.cc-plugin'));
    const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    for (const [name, body] of [
      ['exit', 'echo "fatal: boom" >&2; exit 2'],
      ['empty-fail', 'exit 1'],
      ['signal', 'kill -9 $$'],
    ]) {
      const dir = path.join(sb.tmp, `gitstub-${name}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = ls-files ] && { ${body}; }; done\nexec ${realGit} "$@"\n`, { mode: 0o755 });
      const env = { ...sb.env(A), PATH: `${dir}${path.delimiter}${process.env.PATH}` };
      for (const args of [['status', '--json'], ['cancel', 'task-x', '--json'], ['cancel', '--json'], ['result', '--json'], ['rescue', '--wait', '--json', 'go']]) {
        const r = sb.run(args, { env });
        assert.notEqual(r.status, 0, `${name}: ${args.join(' ')}`);
        assert.match(r.json().error, /Could not check whether \.cc-plugin\/ is tracked/, `${name}: ${args.join(' ')}`);
      }
      }
    await sleep(200);
    assert.ok(isAlive(s.pid), 'no signal was sent');
    assert.deepEqual(snapshot(path.join(sb.repo, '.cc-plugin')), before);
    assert.equal(sb.runs().length, 0);
  } finally {
    s.kill();
    sb.cleanup();
  }
});

test('F176 outside a git workspace the state directory still works', () => {
  const sb = makeSandbox();
  try {
    const plain = path.join(sb.tmp, 'plain');
    fs.mkdirSync(plain);
    const r = sb.run(['rescue', '--wait', '--json', 'no git here'], { cwd: plain, env: sb.env(A) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    sb.cleanup();
  }
});

test('F178 a recorded cancelled with claude still alive (ps failing): status shows the processes, resume is busy', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'holds'], { env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'hold') }, ...A }) });
    const id = r.json().id;
    const pgid = sb.readJob(id, 'job.json').group.pgid;
    // what an interrupted foreground run leaves behind: `cancelled` is recorded but claude is still alive
    fs.writeFileSync(sb.jobFile(id, 'final.json'), JSON.stringify({ status: 'cancelled', reason: 'Cancelled by user.', endedAt: new Date().toISOString() }));
    const psfail = path.join(sb.tmp, 'psfail');
    fs.mkdirSync(psfail);
    fs.writeFileSync(path.join(psfail, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...sb.env({ fake: {}, ...A }), PATH: `${psfail}${path.delimiter}${process.env.PATH}` };
    const status = sb.run(['status', id, '--json'], { env }).json();
    assert.equal(status.hasProcess, true);
    assert.match(status.text, /processes still running/);
    const list = sb.run(['status', '--json'], { env }).json();
    assert.deepEqual(list.withProcesses.map((v) => v.id), [id]);
    assert.equal(sb.run(['resume-candidate', '--json'], { env }).json().reason, 'running');
    const runsBefore = sb.runs().length;
    for (const args of [['rescue', '--json', '--resume', 'again'], ['rescue', '--json', '--resume-job', id, 'again']]) {
      const out = sb.run(args, { env });
      assert.notEqual(out.status, 0, args.join(' '));
      assert.match(out.json().error, /still has processes/, args.join(' '));
    }
    assert.equal(sb.runs().length, runsBefore, 'no claude was started');
    assert.ok(isAlive(pgid));
  } finally {
    sb.cleanup();
  }
});

test('F186 a tracked .CC-PLUGIN/ (other case) is refused like .cc-plugin/, whatever the filesystem', async () => {
  const sb = makeSandbox();
  const s = stranger();
  try {
    const forged = path.join(sb.tmp, 'forged.json');
    fs.writeFileSync(forged, JSON.stringify(record('x', { group: { pgid: s.pid, lstart: s.lstart } })));
    const blob = sb.git(['hash-object', '-w', forged]).trim();
    sb.git(['update-index', '--add', '--cacheinfo', `100644,${blob},.CC-PLUGIN/jobs/x/job.json`]);
    assert.match(sb.git(['ls-files']), /\.CC-PLUGIN\/jobs\/x\/job\.json/);
    for (const args of [['status', '--json'], ['cancel', 'x', '--json'], ['cancel', '--json']]) {
      const r = sb.run(args, { env: sb.env(A) });
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.json().error, /tracked by git/, args.join(' '));
    }
    await sleep(200);
    assert.ok(isAlive(s.pid), 'no signal was sent');
    // nothing tracked: the normal path still works
    sb.git(['rm', '-q', '--cached', '-r', '.CC-PLUGIN']);
    assert.equal(sb.run(['status', '--json'], { env: sb.env(A) }).status, 0);
  } finally {
    s.kill();
    sb.cleanup();
  }
});

test('F190 an unreadable jobs directory is an error for status, not "no jobs"', { skip: process.getuid?.() === 0 }, () => {
  const sb = makeSandbox();
  const jobs = path.join(sb.repo, '.cc-plugin', 'jobs');
  try {
    forge(sb, 'task-x', record('task-x'));
    fs.chmodSync(jobs, 0o000);
    const r = sb.run(['status', '--json'], { env: sb.env(A) });
    assert.notEqual(r.status, 0);
    assert.match(r.json().error, /EACCES|permission/i);
  } finally {
    fs.chmodSync(jobs, 0o755);
    sb.cleanup();
  }
});

test('cancel --__proto__ and --constructor are unknown options: the only active job stays alive', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'holds'], { env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'hold') }, ...A }) });
    const id = r.json().id;
    const pgid = sb.readJob(id, 'job.json').group.pgid;
    for (const name of ['__proto__', 'constructor', 'hasOwnProperty']) {
      const out = sb.run(['cancel', `--${name}`, '--json'], { env: sb.env(A) });
      assert.notEqual(out.status, 0, name);
      assert.match(out.json().error, /Unknown option/, name);
      assert.ok(isAlive(pgid), `alive after --${name}`);
    }
    assert.equal(sb.run(['cancel', '--json'], { env: sb.env(A) }).status, 0);
    await waitFor(() => !isAlive(pgid));
  } finally {
    sb.cleanup();
  }
});

test('7.5 EPERM from a probe means "still there": status shows running and writes no final state; cancel errors, signals nothing, records nothing', async () => {
  const sb = makeSandbox();
  const s = stranger();
  try {
    // the measured sandbox behaviour: EPERM for the pid, ESRCH for its group
    forge(sb, 'outside', record('outside', { recorder: { pid: s.pid, lstart: s.lstart }, group: { pgid: s.pid, lstart: s.lstart } }));
    const env = sb.env({ CC_PLUGIN_TEST_PROBE_EPERM: String(s.pid), ...A });
    const status = sb.run(['status', 'outside', '--json'], { env }).json();
    assert.equal(status.status, 'running');
    assert.equal(fs.existsSync(sb.jobFile('outside', 'final.json')), false, 'no fallback verdict');
    const list = sb.run(['status', '--json'], { env }).json();
    assert.deepEqual(list.running.map((v) => v.id), ['outside']);
    assert.equal(fs.existsSync(sb.jobFile('outside', 'final.json')), false);

    for (const args of [['cancel', 'outside', '--json'], ['cancel', '--json']]) {
      const r = sb.run(args, { env });
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.json().error, /escalated permissions/, args.join(' '));
    }
    assert.equal(fs.existsSync(sb.jobFile('outside', 'final.json')), false, 'cancelled was not recorded');
    await sleep(200);
    assert.ok(isAlive(s.pid), 'no signal was sent');
    // a dead recorder with no group and EPERM is still "running", never a verdict
    forge(sb, 'recorder-only', record('recorder-only', { recorder: { pid: s.pid, lstart: null }, group: null }));
    assert.equal(sb.run(['status', 'recorder-only', '--json'], { env }).json().status, 'running');
    assert.equal(fs.existsSync(sb.jobFile('recorder-only', 'final.json')), false);
    assert.notEqual(sb.run(['cancel', 'recorder-only', '--json'], { env }).status, 0);
    assert.equal(fs.existsSync(sb.jobFile('recorder-only', 'final.json')), false);
    // with the sandbox gone the same record can be cancelled normally
    assert.equal(sb.run(['cancel', 'outside', '--json'], { env: sb.env(A) }).status, 0);
    await waitFor(() => !isAlive(s.pid), { what: 'the group to stop' });
  } finally {
    s.kill();
    sb.cleanup();
  }
});

test('7.5 the signal itself answering EPERM is an error too, and does not claim success', async () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--json', '--background', 'holds'], { env: sb.env({ fake: { holdFile: path.join(sb.tmp, 'hold') }, ...A }) });
    const id = r.json().id;
    const pgid = sb.readJob(id, 'job.json').group.pgid;
    // probes see the group (the hook only affects the pid probe and signals here), signals get EPERM
    const out = sb.run(['cancel', id, '--json'], { env: sb.env({ CC_PLUGIN_TEST_PROBE_EPERM: String(pgid), ...A }) });
    assert.notEqual(out.status, 0);
    assert.match(out.json().error, /escalated permissions/);
    assert.equal(fs.existsSync(sb.jobFile(id, 'final.json')), false);
    assert.ok(isAlive(pgid));
  } finally {
    sb.cleanup();
  }
});
