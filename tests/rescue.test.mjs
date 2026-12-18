import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resumeState } from '../runtime/lib/jobs.mjs';
import * as store from '../runtime/lib/store.mjs';
import { isAlive, makeSandbox, waitFor } from './helpers.mjs';

const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const A = { CODEX_THREAD_ID: 'thread-A' };

// Run a rescue and return { r, out } (out = parsed JSON when there is one).
function rescue(sb, args, fake = {}, env = {}) {
  const r = sb.run(['rescue', '--json', ...args], { env: sb.env({ fake, ...A, ...env }) });
  return { r, out: r.stdout ? r.json() : null };
}

const authFailure = {
  events: [{ type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Not logged in' }] } }],
  resultExtra: { is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login' },
  exitCode: 1,
};

// --- 6.1 ------------------------------------------------------------------------

test('6.1 control flags come first; option-like words in the task stay in the task', () => {
  const sb = makeSandbox();
  try {
    const { out } = rescue(sb, ['--wait', '--model', 'haiku', '--effort', 'low', 'fix the parser', '--model', 'flag', '--write']);
    assert.equal(out.status, 'completed');
    const argv = sb.runs()[0].argv;
    assert.equal(argv.at(-1), 'fix the parser --model flag --write');
    assert.equal(flagValue(argv, '--model'), 'haiku');
    assert.equal(flagValue(argv, '--effort'), 'low');
    assert.equal(flagValue(argv, '--permission-mode'), 'plan', 'a --write inside the task text is not the flag');
    assert.equal(argv.filter((a) => a === '--model').length, 1);
  } finally {
    sb.cleanup();
  }
});

test('nonblank multiline rescue text reaches Claude unchanged', () => {
  const sb = makeSandbox();
  try {
    const task = '  first line\n    --write is part of the task\n\n';
    assert.equal(rescue(sb, ['--wait', '--', task]).out.status, 'completed');
    const argv = sb.runs()[0].argv;
    assert.equal(flagValue(argv, '--permission-mode'), 'plan');
    assert.equal(argv.at(-1), task);
  } finally {
    sb.cleanup();
  }
});

test('6.1 model and effort are only passed when given; --write selects auto mode', () => {
  const sb = makeSandbox();
  try {
    rescue(sb, ['--wait', 'plain task']);
    let argv = sb.runs().at(-1).argv;
    assert.ok(!argv.includes('--model') && !argv.includes('--effort'));
    assert.equal(flagValue(argv, '--permission-mode'), 'plan');
    rescue(sb, ['--write', 'fix the bug']);
    argv = sb.runs().at(-1).argv;
    assert.equal(flagValue(argv, '--permission-mode'), 'auto');
    const job = sb.readJob(sb.jobIds().at(-1), 'job.json');
    assert.equal(job.write, true);
  } finally {
    sb.cleanup();
  }
});

test('6.1 invalid effort and conflicting or missing arguments never start claude', () => {
  const sb = makeSandbox();
  try {
    let { r, out } = rescue(sb, ['--effort', 'minimal', 'task']);
    assert.notEqual(r.status, 0);
    assert.match(out.error, /low, medium, high, xhigh, max/);
    ({ r, out } = rescue(sb, ['--resume', '--fresh', 'task']));
    assert.match(out.error, /only one/);
    ({ r, out } = rescue(sb, ['--resume-job', 'x', '--fresh', 'task']));
    assert.match(out.error, /only one/);
    ({ r, out } = rescue(sb, ['--resume-job', 'x', '--resume', 'task']));
    assert.match(out.error, /only one/);
    for (const flags of [[], ['--fresh'], ['--background'], ['--wait', '--write'], ['--', '  \t\n']]) {
      ({ r, out } = rescue(sb, flags));
      assert.notEqual(r.status, 0, flags.join(' '));
      assert.match(out.error, /No task text/);
    }
    assert.equal(sb.runs().length, 0);
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});

test('6.1 a CLI that refuses auto mode: the job fails with the reason and is not retried', () => {
  const sb = makeSandbox();
  try {
    const { r, out } = rescue(sb, ['--write', 'fix it'], { refuseAuto: true, noResult: true });
    assert.notEqual(r.status, 0);
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /permission mode "auto" is not available/);
    assert.equal(sb.runs().length, 1, 'exactly one attempt');
    assert.equal(flagValue(sb.runs()[0].argv, '--permission-mode'), 'auto');
  } finally {
    sb.cleanup();
  }
});

// --- 6.2 ------------------------------------------------------------------------

const candidate = (sb, env = {}) => sb.run(['resume-candidate', '--json'], { env: sb.env({ ...A, ...env }) }).json();
const sessionOf = (sb, id) => sb.readJob(id, 'final.json').sessionId;

test('6.2 --resume continues the newest resumable session, default prompt without task text', () => {
  const sb = makeSandbox();
  try {
    assert.equal(candidate(sb).available, false);
    let { r, out } = rescue(sb, ['--resume', 'go on']);
    assert.match(out.error, /No resumable/);
    assert.equal(sb.runs().length, 0);

    const first = rescue(sb, ['first task']).out;
    assert.equal(candidate(sb).id, first.id);
    const second = rescue(sb, ['--resume']).out;
    assert.equal(second.status, 'completed');
    let argv = sb.runs().at(-1).argv;
    assert.equal(flagValue(argv, '--resume'), sessionOf(sb, first.id));
    assert.ok(!argv.includes('--session-id'));
    assert.equal(argv.at(-1), 'Continue the previous task from where you left off.');
    assert.equal(sb.readJob(second.id, 'job.json').resumedFrom, first.id);

    const beforeBlankResume = sb.runs().length;
    const blankResume = rescue(sb, ['--resume', '--', '  \t\n']).out;
    assert.equal(blankResume.status, 'completed');
    const runs = sb.runs();
    assert.equal(runs.length, beforeBlankResume + 1);
    assert.equal(runs.at(-1).argv.at(-1), 'Continue the previous task from where you left off.');

    rescue(sb, ['--resume', 'apply fix one']);
    assert.equal(sb.runs().at(-1).argv.at(-1), 'apply fix one');
  } finally {
    sb.cleanup();
  }
});

test('6.2 --fresh always starts a new session', () => {
  const sb = makeSandbox();
  try {
    const first = rescue(sb, ['first']).out;
    rescue(sb, ['--fresh', 'second']);
    const argv = sb.runs().at(-1).argv;
    assert.ok(!argv.includes('--resume'));
    assert.notEqual(flagValue(argv, '--session-id'), sessionOf(sb, first.id));
  } finally {
    sb.cleanup();
  }
});

test('6.2 --resume-job: needs task text, never re-picks, rejects unresumable jobs', () => {
  const sb = makeSandbox();
  try {
    const t1 = rescue(sb, ['one']).out;
    const t2 = rescue(sb, ['--fresh', 'two']).out; // newer than t1
    let { r, out } = rescue(sb, ['--resume-job', t1.id]);
    assert.match(out.error, /requires task text/);
    ({ r, out } = rescue(sb, ['--resume-job', t1.id, '--', '  \t\n']));
    assert.notEqual(r.status, 0);
    assert.match(out.error, /requires task text/);
    assert.equal(sb.runs().length, 2);
    ({ out } = rescue(sb, ['--resume-job', t1.id, 'continue one']));
    assert.equal(out.status, 'completed');
    const argv = sb.runs().at(-1).argv;
    assert.equal(flagValue(argv, '--resume'), sessionOf(sb, t1.id), 'resumed T1 although T2 is newer');
    assert.notEqual(sessionOf(sb, t1.id), sessionOf(sb, t2.id));
    ({ out } = rescue(sb, ['--resume-job', 'no-such-job', 'x']));
    assert.match(out.error, /cannot be resumed/);
    const failed = rescue(sb, ['--wait', 'dies'], { noResult: true, exitCode: 2 }).out;
    ({ out } = rescue(sb, ['--resume-job', failed.id, 'x']));
    assert.match(out.error, /cannot be resumed/);
  } finally {
    sb.cleanup();
  }
});

test('6.2 jobs that never established a session are skipped, including authentication failures', () => {
  const sb = makeSandbox();
  try {
    const good = rescue(sb, ['good']).out;
    rescue(sb, ['dies without result'], { noResult: true, exitCode: 3, stderr: 'boom' });
    assert.equal(candidate(sb).id, good.id, 'newest job has no session: skip to the older one');
    const auth = rescue(sb, ['auth failure'], authFailure);
    assert.equal(auth.out.status, 'failed');
    assert.equal(auth.out.auth, true);
    assert.equal(candidate(sb).id, good.id, 'error result event for authentication is not resumable');
    rescue(sb, ['--resume', 'next']);
    assert.equal(flagValue(sb.runs().at(-1).argv, '--resume'), sessionOf(sb, good.id));
  } finally {
    sb.cleanup();
  }
});

test('6.2 out-of-order finish: the job that ended last is the candidate', async () => {
  const sb = makeSandbox();
  try {
    const hold1 = path.join(sb.tmp, 'hold1');
    const hold2 = path.join(sb.tmp, 'hold2');
    const t1 = rescue(sb, ['--background', 'slow one'], { holdFile: hold1 }).out;
    const t2 = rescue(sb, ['--background', '--fresh', 'fast one'], { holdFile: hold2 }).out;
    assert.match(rescue(sb, ['--resume', 'x']).out.error, /still running or still has processes/);
    fs.writeFileSync(hold2, '');
    await waitFor(() => fs.existsSync(sb.jobFile(t2.id, 'final.json')));
    await waitFor(() => !isAlive(sb.readJob(t2.id, 'job.json').recorder.pid));
    fs.writeFileSync(hold1, '');
    await waitFor(() => fs.existsSync(sb.jobFile(t1.id, 'final.json')));
    await waitFor(() => !isAlive(sb.readJob(t1.id, 'job.json').recorder.pid));
    assert.ok(sb.readJob(t2.id, 'final.json').endedAt < sb.readJob(t1.id, 'final.json').endedAt);
    assert.equal(candidate(sb).id, t1.id);
    rescue(sb, ['--resume', 'go']);
    assert.equal(flagValue(sb.runs().at(-1).argv, '--resume'), sessionOf(sb, t1.id));
  } finally {
    sb.cleanup();
  }
});

test('6.2 a crashed rescue is decided on the spot, without anyone running status', async () => {
  const sb = makeSandbox();
  try {
    const good = rescue(sb, ['earlier, finished']).out;
    const hold = path.join(sb.tmp, 'hold');
    const crashed = rescue(sb, ['--background', '--fresh', 'will crash'], { holdFile: hold }).out;
    const job = sb.readJob(crashed.id, 'job.json');
    assert.equal(candidate(sb).available, false, 'while it runs, nothing is resumable');
    process.kill(-job.group.pgid, 'SIGKILL'); // worker and stub claude die together
    await waitFor(() => !isAlive(job.group.pgid));
    assert.equal(fs.existsSync(sb.jobFile(crashed.id, 'final.json')), false, 'nobody has judged it yet');
    const c = candidate(sb);
    assert.equal(c.available, true);
    assert.equal(c.id, good.id);
    assert.equal(sb.readJob(crashed.id, 'final.json').status, 'unknown', 'decided by resume-candidate itself');
    assert.equal(rescue(sb, ['--resume', 'carry on']).out.status, 'completed');
  } finally {
    sb.cleanup();
  }
});

test('6.2 --resume directly after a crash does not see a phantom running rescue', async () => {
  const sb = makeSandbox();
  try {
    const good = rescue(sb, ['finished']).out;
    const crashed = rescue(sb, ['--background', '--fresh', 'crash'], { holdFile: path.join(sb.tmp, 'never') }).out;
    const job = sb.readJob(crashed.id, 'job.json');
    process.kill(-job.group.pgid, 'SIGKILL');
    await waitFor(() => !isAlive(job.group.pgid));
    const { out } = rescue(sb, ['--resume', 'go']);
    assert.equal(out.status, 'completed');
    assert.equal(flagValue(sb.runs().at(-1).argv, '--resume'), sessionOf(sb, good.id));
  } finally {
    sb.cleanup();
  }
});

test('6.2 a running rescue blocks --resume and --resume-job but not --fresh', () => {
  const sb = makeSandbox();
  try {
    const done = rescue(sb, ['finished']).out;
    const hold = path.join(sb.tmp, 'hold');
    rescue(sb, ['--background', '--fresh', 'running'], { holdFile: hold });
    for (const args of [['--resume', 'x'], ['--resume-job', done.id, 'x']]) {
      const { r, out } = rescue(sb, args);
      assert.notEqual(r.status, 0);
      assert.match(out.error, /status.*cancel/);
    }
    const c = candidate(sb);
    assert.deepEqual([c.available, c.reason], [false, 'running']);
    const fresh = rescue(sb, ['--fresh', 'parallel']).out;
    assert.equal(fresh.status, 'completed');
    fs.writeFileSync(hold, '');
  } finally {
    sb.cleanup();
  }
});

test('6.2 a rescue running in another worktree does not block resuming here', async () => {
  const sb = makeSandbox();
  try {
    const wt2 = path.join(sb.tmp, 'wt2');
    sb.git(['worktree', 'add', '-q', '-b', 'other', wt2]);
    const hold = path.join(sb.tmp, 'hold');
    sb.run(['rescue', '--json', '--background', 'elsewhere'], { cwd: wt2, env: sb.env({ fake: { holdFile: hold }, ...A }) });
    const done = rescue(sb, ['done here']).out;
    assert.equal(candidate(sb).id, done.id);
    assert.equal(rescue(sb, ['--resume', 'continue']).out.status, 'completed');
    fs.writeFileSync(hold, '');
  } finally {
    sb.cleanup();
  }
});

test('6.2 cancelled but still has processes: resume is blocked until cancel really terminates them', async () => {
  const sb = makeSandbox();
  try {
    const t1 = rescue(sb, ['one']).out;
    const hold = path.join(sb.tmp, 'hold');
    const t2 = rescue(sb, ['--background', '--resume', 'continue'], { holdFile: hold }).out;
    const pgid = sb.readJob(t2.id, 'job.json').group.pgid;
    const failCancel = sb.run(['cancel', t2.id, '--json'], { env: sb.env({ ...A, CC_PLUGIN_TEST_KILL_FAIL_PGIDS: String(pgid) }) });
    assert.notEqual(failCancel.status, 0);
    assert.equal(sb.readJob(t2.id, 'final.json').status, 'cancelled');
    for (const args of [['--resume', 'x'], ['--resume-job', t1.id, 'x']]) {
      assert.match(rescue(sb, args).out.error, /still running or still has processes/);
    }
    assert.equal(candidate(sb).reason, 'running');
    const ok = sb.run(['cancel', t2.id, '--json'], { env: sb.env(A) });
    assert.equal(ok.status, 0, ok.stdout);
    assert.equal(rescue(sb, ['--resume', 'x']).out.status, 'completed');
  } finally {
    sb.cleanup();
  }
});

// --- 6.3 ------------------------------------------------------------------------

test('6.3 only resumable jobs end with a claude --resume command', () => {
  const sb = makeSandbox();
  try {
    const ok = rescue(sb, ['fine']).out;
    assert.match(ok.text, new RegExp(`Resume in Claude: claude --resume ${sessionOf(sb, ok.id)}`));
    assert.equal(ok.resumeCommand, `claude --resume ${sessionOf(sb, ok.id)}`);
    const noResult = rescue(sb, ['dies'], { noResult: true, exitCode: 1, stderr: 'oops' }).out;
    assert.doesNotMatch(noResult.text, /claude --resume/);
    const auth = rescue(sb, ['auth'], authFailure).out;
    assert.doesNotMatch(auth.text, /claude --resume/);
    assert.match(auth.text, /setup/);
    const viaResult = sb.run(['result', ok.id], { env: sb.env(A) }).stdout;
    assert.match(viaResult, /claude --resume/);
    assert.doesNotMatch(sb.run(['result', auth.id], { env: sb.env(A) }).stdout, /claude --resume/);
  } finally {
    sb.cleanup();
  }
});

test('6.2 write permission is decided again on every resume', () => {
  const sb = makeSandbox();
  try {
    rescue(sb, ['read only first']);
    const upgraded = rescue(sb, ['--resume', '--write', 'now edit']).out;
    assert.equal(flagValue(sb.runs().at(-1).argv, '--permission-mode'), 'auto');
    assert.equal(sb.readJob(upgraded.id, 'job.json').write, true);
    assert.ok(!sb.runs().at(-1).argv.includes('--tools'));
    const downgraded = rescue(sb, ['--resume', 'just look']).out;
    assert.equal(flagValue(sb.runs().at(-1).argv, '--permission-mode'), 'plan');
    assert.equal(sb.readJob(downgraded.id, 'job.json').write, false);
    assert.equal(flagValue(sb.runs().at(-1).argv, '--tools'), 'Read,Glob,Grep');
  } finally {
    sb.cleanup();
  }
});

test('6.2 an error result that only looks like an authentication failure is not resumable', () => {
  const sb = makeSandbox();
  try {
    const good = rescue(sb, ['good']).out;
    // a session id and an error result, but none of the structured auth markers: only the text says so
    const textOnly = rescue(sb, ['text only'], { resultExtra: { is_error: true, subtype: 'error_during_execution', result: 'Not logged in' }, exitCode: 1 }).out;
    assert.equal(textOnly.status, 'failed');
    assert.equal(textOnly.auth, true);
    assert.doesNotMatch(textOnly.text, /claude --resume/);
    assert.equal(candidate(sb).id, good.id, 'the text-only auth failure is skipped');
    assert.doesNotMatch(sb.run(['result', textOnly.id], { env: sb.env(A) }).stdout, /claude --resume/);
    assert.match(rescue(sb, ['--resume-job', textOnly.id, 'again']).out.error, /cannot be resumed/);
  } finally {
    sb.cleanup();
  }
});

test('6.2 a failed task that merely talks about login and authentication stays resumable', () => {
  const sb = makeSandbox();
  try {
    const text = 'the /login route returns 500 when authentication middleware throws; the credential store is down';
    const failed = rescue(sb, ['investigate the login route'], { resultExtra: { is_error: true, subtype: 'error_during_execution', result: text }, exitCode: 1 }).out;
    assert.equal(failed.status, 'failed');
    assert.ok(!failed.auth, 'not an authentication failure');
    assert.match(failed.text, new RegExp(`Resume in Claude: claude --resume ${sessionOf(sb, failed.id)}`));
    assert.equal(candidate(sb).id, failed.id);
    // the CLI's own wording is still recognised
    const notLoggedIn = rescue(sb, ['x'], { resultExtra: { is_error: true, subtype: 'error_during_execution', result: 'Invalid API key · Please run /login' }, exitCode: 1 }).out;
    assert.equal(notLoggedIn.auth, true);
    assert.doesNotMatch(notLoggedIn.text, /claude --resume/);
  } finally {
    sb.cleanup();
  }
});

test('6.3 a failed job with a non-auth result still shows the session and resume command', () => {
  const sb = makeSandbox();
  try {
    const failed = rescue(sb, ['hits a limit'], { resultExtra: { is_error: true, subtype: 'error_max_turns', result: 'Reached the turn limit' }, exitCode: 1 }).out;
    assert.equal(failed.status, 'failed');
    assert.ok(!failed.auth);
    assert.match(failed.text, /Reached the turn limit/);
    assert.match(failed.text, new RegExp(`Resume in Claude: claude --resume ${sessionOf(sb, failed.id)}`));
    assert.match(sb.run(['result', failed.id], { env: sb.env(A) }).stdout, /Resume in Claude: claude --resume /);
  } finally {
    sb.cleanup();
  }
});

test('6.1 only the command\'s own control flags are flags: the first unknown --token starts the task text', () => {
  const sb = makeSandbox();
  try {
    const run = (args) => {
      sb.run(['rescue', '--json', ...args], { env: sb.env({ fake: {}, ...A }) });
      const call = sb.runs().at(-1);
      return { mode: flagValue(call.argv, '--permission-mode'), prompt: call.argv.at(-1) };
    };
    assert.deepEqual(run(['--wait', '--dry-run', '--write', 'is', 'not', 'working']), { mode: 'plan', prompt: '--dry-run --write is not working' });
    assert.deepEqual(run(['--wait', '--', '--write', 'x']), { mode: 'plan', prompt: '--write x' });
    assert.deepEqual(run(['--write', '--wait', 'fix', 'it']), { mode: 'auto', prompt: 'fix it' });
    assert.deepEqual(run(['--wait', '--write', '--', '--write', 'x']), { mode: 'auto', prompt: '--write x' });
  } finally {
    sb.cleanup();
  }
});

test('7.4 --json after the free text starts (unknown flag or `--`) is text, not a control flag', () => {
  const sb = makeSandbox();
  try {
    for (const args of [['--wait', '--dry-run', '--json'], ['--wait', '--', '--json']]) {
      const r = sb.run(['rescue', ...args], { env: sb.env({ fake: {} }) });
      assert.equal(r.status, 0, r.stderr);
      assert.throws(() => JSON.parse(r.stdout), SyntaxError, 'plain text output');
      assert.ok(sb.runs().at(-1).argv.at(-1).includes('--json'));
    }
  } finally {
    sb.cleanup();
  }
});

test('7.4 adversarial-review keeps --scope/--json handling and takes unknown flags as focus text', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const ok = sb.run(['adversarial-review', '--scope', 'working-tree', '--json'], { env: sb.env({ fake: {} }) });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(typeof ok.json().text, 'string');
    sb.run(['adversarial-review', '--json', '--bogus', 'look', 'hard'], { env: sb.env({ fake: {} }) });
    assert.match(sb.runs().at(-1).argv.at(-1), /User focus: --bogus look hard/);
  } finally {
    sb.cleanup();
  }
});

test('6.3 a failed job exits non-zero but its --json carries the reason in `text` (no `error` field)', () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['rescue', '--wait', '--json', 'fails'], { env: sb.env({ fake: { resultExtra: { is_error: true, subtype: 'error_max_turns', result: 'Reached the turn limit' }, exitCode: 1 }, ...A }) });
    assert.notEqual(r.status, 0);
    const out = r.json();
    assert.equal(out.status, 'failed');
    assert.equal(out.error, undefined);
    assert.match(out.text, /Reached the turn limit/);
  } finally {
    sb.cleanup();
  }
});

test('F181 an empty --resume-job value is an error, not "not passed"', () => {
  const sb = makeSandbox();
  try {
    for (const empty of ['', '   ']) {
      const { r, out } = rescue(sb, ['--resume-job', empty, 'task']);
      assert.notEqual(r.status, 0);
      assert.match(out.error, /--resume-job requires a job id/);
    }
    const both = rescue(sb, ['--resume', '--resume-job', '', 'task']);
    assert.notEqual(both.r.status, 0);
    assert.match(both.out.error, /Choose only one of/);
    const fresh = rescue(sb, ['--fresh', '--resume-job', '', 'task']);
    assert.match(fresh.out.error, /Choose only one of/);
    assert.equal(sb.runs().length, 0, 'claude was never called');
    assert.deepEqual(sb.jobIds(), [], 'no job was created');
  } finally {
    sb.cleanup();
  }
});


test('an internal resume id from another thread is refused even after workspace discovery', () => {
  const sb = makeSandbox();
  try {
    const own = rescue(sb, ['own session']).out;
    const B = { CODEX_THREAD_ID: 'thread-B' };
    const other = rescue(sb, ['other session'], {}, B).out;
    assert.equal(sb.run(['result', '--json', other.id], { env: sb.env(A) }).json().id, other.id);
    const crossThread = rescue(sb, ['--resume-job', other.id, 'continue'], {}, A);
    assert.equal(crossThread.r.status, 1);
    assert.match(crossThread.out.error, /cannot be resumed/);
    assert.equal(sb.runs().length, 2, 'no silent fall back to the session’s own candidate');
    assert.equal(candidate(sb).id, own.id);
    const noThread = rescue(sb, ['--resume-job', other.id, 'continue'], {}, { CODEX_THREAD_ID: '' });
    assert.equal(noThread.out.status, 'completed');
    assert.equal(flagValue(sb.runs().at(-1).argv, '--resume'), sessionOf(sb, other.id));
  } finally {
    sb.cleanup();
  }
});


test('resume candidate reads only the needed history, or only the specified id', () => {
  const sb = makeSandbox();
  const open = fs.openSync;
  const reads = [];
  try {
    const ids = Array.from({ length: 50 }, (_, index) => {
      const id = `task-history-${index}`;
      const stamp = new Date(Date.UTC(2026, 1, 1, 0, 0, index)).toISOString();
      store.createJobDir(sb.repo, id);
      store.writeJobRecord(sb.repo, id, { id, kind: 'rescue', startedAt: stamp, recorder: { pid: 999999, lstart: null }, group: null, threadId: A.CODEX_THREAD_ID });
      store.writeFinal(sb.repo, id, { status: 'completed', endedAt: stamp });
      fs.appendFileSync(sb.jobFile(id, 'events.jsonl'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: id }) + '\n');
      return id;
    });
    fs.openSync = function (file, ...args) {
      if (String(file).endsWith('/events.jsonl') && (args[0] & fs.constants.O_NOFOLLOW)) reads.push(path.basename(path.dirname(file)));
      return open.call(this, file, ...args);
    };
    assert.equal(resumeState(sb.repo, A.CODEX_THREAD_ID).candidate.id, ids.at(-1));
    assert.deepEqual(reads.splice(0), [ids.at(-1)], 'one event log read from 50 resumable jobs');
    assert.equal(resumeState(sb.repo, A.CODEX_THREAD_ID, ids[0]).candidate.id, ids[0]);
    assert.deepEqual(reads.splice(0), [ids[0]]);
    assert.equal(resumeState(sb.repo, 'other', ids[0]).candidate, null);
    assert.deepEqual(reads, []);

    fs.writeFileSync(sb.jobFile(ids.at(-1), 'events.jsonl'), '');
    assert.equal(resumeState(sb.repo, A.CODEX_THREAD_ID).candidate.id, ids.at(-2));
    assert.deepEqual(reads.splice(0), [ids.at(-1), ids.at(-2)]);
    for (const id of ids) fs.writeFileSync(sb.jobFile(id, 'events.jsonl'), '');
    assert.equal(resumeState(sb.repo, A.CODEX_THREAD_ID).candidate, null);
    assert.deepEqual(reads.splice(0), [...ids].reverse());

    const live = rescue(sb, ['--background', 'busy'], { holdFile: path.join(sb.tmp, 'hold') }).out;
    const state = resumeState(sb.repo, A.CODEX_THREAD_ID, ids[0]);
    assert.equal(state.candidate, null);
    assert.deepEqual(state.busy.map((record) => record.id), [live.id]);
    assert.deepEqual(reads, []);
  } finally {
    fs.openSync = open;
    sb.cleanup();
  }
});
