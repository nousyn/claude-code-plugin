// Claude CLI: argv construction and process launching (foreground, background worker).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

import { describeProcess, killGroup } from './proc.mjs';
import { judge } from './judge.mjs';
import { eventsOf, makeFinal } from './jobs.mjs';
import * as store from './store.mjs';

// `--` keeps a prompt that starts with dashes from being read as an option.
export function buildClaudeArgs({ prompt, sessionId, resumeId, permissionMode, model, effort, jsonSchema }) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (resumeId) args.push('--resume', resumeId);
  else if (sessionId) args.push('--session-id', sessionId);
  args.push('--permission-mode', permissionMode);
  // `-p` skips the trust check and would load the reviewed repository's own settings (and hooks):
  // every read-only run ignores them. Decided by the mode of this very call, so resumes re-evaluate it.
  if (permissionMode === 'plan') {
    args.push(
      '--setting-sources', 'user',
      '--tools', 'Read,Glob,Grep',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--permission-prompts', 'none',
    );
  }
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (jsonSchema) args.push('--json-schema', jsonSchema);
  args.push('--', prompt);
  return args;
}

export function claudeVersion() {
  const res = spawnSync('claude', ['--version'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) return null;
  return (res.stdout || '').trim() || 'unknown';
}

// Test hook: make the next spawn of `what` fail even though the preflight passed.
// `<what>-throw` makes spawn() itself throw synchronously (a NUL byte in the file name).
const bin = (what, real) => {
  const hook = process.env.CC_PLUGIN_TEST_SPAWN_FAIL;
  if (hook === what) return `/nonexistent/${what}-spawn-fail`;
  if (hook === `${what}-throw`) return `${real}\0`;
  return real;
};

function spawnAsync(cmd, args, opts) {
  let child;
  try {
    child = spawn(cmd, args, opts);
  } catch (error) {
    return Promise.resolve({ error }); // synchronous failures (E2BIG, bad arguments) take the same path
  }
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('spawn', () => {
      child.on('error', () => {});
      resolve({ child });
    });
  });
}

// O_NOFOLLOW: a planted link in place of a log file is refused (ELOOP), never written through.
const openAppend = (file) => fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o644);
const openLogs = (root, id) => ({
  out: openAppend(store.jobFile(root, id, 'events.jsonl')),
  err: openAppend(store.jobFile(root, id, 'stderr.log')),
});

// Write the final state of a run that ended (or failed to start); report what actually stuck.
function finish(root, id, verdictInput, extra = {}) {
  const verdict = judge({ stderr: store.readText(root, id, 'stderr.log'), events: eventsOf(root, id), ...verdictInput });
  const res = store.writeFinal(root, id, makeFinal(verdict, extra));
  return res.ok || res.reason === 'exists' ? store.readFinal(root, id) : null; // null: job was deleted
}

// Foreground: claude is its own process-group leader, we stay and record its final state.
// Returns the final record that is in effect, or null when the job was cleaned up meanwhile.
export async function runForeground(root, job, args) {
  const id = job.id;
  const { out, err } = openLogs(root, id);
  const run = await spawnAsync(bin('claude', 'claude'), args, { cwd: root, detached: true, stdio: ['ignore', out, err] });
  fs.closeSync(out);
  fs.closeSync(err);
  const recorder = job.recorder ?? describeProcess(process.pid);
  if (run.error) {
    store.writeJobRecord(root, id, { ...job, recorder, group: null });
    return finish(root, id, { spawnError: run.error });
  }
  const proc = describeProcess(run.child.pid);
  const group = { pgid: proc.pid, lstart: proc.lstart };
  store.writeJobRecord(root, id, { ...job, recorder, group });
  let interrupted = false;
  let giveUp;
  const exited = new Promise((resolve) => {
    run.child.once('close', (code, signal) => resolve({ code, signal }));
    giveUp = () => resolve({ stuck: true });
  });
  const onSignal = (sig) => {
    if (interrupted) return; // one round of SIGTERM -> wait -> SIGKILL; later signals do not start another
    interrupted = true;
    store.writeFinal(root, id, makeFinal({ status: 'cancelled', reason: `Interrupted (${sig}).` }));
    // If claude cannot be stopped the companion must not hang: it reports through the normal output path.
    killGroup(group).then((ok) => ok || giveUp(), giveUp);
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => [s, () => onSignal(s)]);
  for (const [s, h] of handlers) process.on(s, h);
  const exit = await exited;
  for (const [s, h] of handlers) process.off(s, h);
  if (exit.stuck) {
    run.child.unref(); // let the companion exit; the job is `cancelled` and `status` shows the leftover processes
    return store.readFinal(root, id);
  }
  return finish(root, id, { exitCode: exit.code, signal: exit.signal }, { exitCode: exit.code, signal: exit.signal });
}

// Background: write the request, start a detached worker (new process group; claude joins it),
// record job.json with the worker as recorder and group leader, and return at once.
export async function launchBackground(root, job, args, selfScript) {
  const id = job.id;
  store.writeFileOnce(root, id, 'request.json', JSON.stringify({ args, cwd: root }) + '\n');
  const worker = await spawnAsync(bin('worker', process.execPath), [selfScript, 'worker', '--root', root, '--job-id', id], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
  });
  if (worker.error) {
    store.writeJobRecord(root, id, { ...job, recorder: job.recorder ?? describeProcess(process.pid), group: null });
    return finish(root, id, { spawnError: worker.error });
  }
  worker.child.unref();
  const proc = describeProcess(worker.child.pid);
  store.writeJobRecord(root, id, { ...job, recorder: proc, group: { pgid: proc.pid, lstart: proc.lstart } });
  return null;
}

// The worker process: run claude inside our own process group, then record the final state.
export async function runWorker(root, id) {
  try {
    store.guardState(root); // tracked or linked state directory: touch nothing
  } catch {
    return 1;
  }
  const req = store.readRequest(root, id);
  if (!req) return 1;
  const { out, err } = openLogs(root, id);
  const run = await spawnAsync(bin('claude', 'claude'), req.args, { cwd: req.cwd, stdio: ['ignore', out, err] });
  fs.closeSync(out);
  fs.closeSync(err);
  if (run.error) {
    finish(root, id, { spawnError: run.error });
    return 1;
  }
  const exit = await new Promise((resolve) => run.child.once('close', (code, signal) => resolve({ code, signal })));
  finish(root, id, { exitCode: exit.code, signal: exit.signal }, { exitCode: exit.code, signal: exit.signal });
  return 0;
}
