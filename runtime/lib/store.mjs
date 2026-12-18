// Per-job storage under <workspace root>/.cc-plugin/. No locks: job.json is written once,
// final.json can only be created once (link(2) fails with EEXIST), deletion is a rename.
//
//   .cc-plugin/.gitignore        "*"  (the whole directory is invisible to git)
//   .cc-plugin/jobs/<id>/        request.json job.json final.json events.jsonl stderr.log
//   .cc-plugin/trash/<id>-<rnd>  directories being deleted
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { spawnSync } from 'node:child_process';

import { recorderExited, sleepSync } from './proc.mjs';

export const MAX_FINISHED_JOBS = 50;
export const REVIEW_INPUT_FILE = 'review-input.txt';
const REVIEW_CAPTURE_FILE = 'review-capture.json';

export const stateDir = (root) => path.join(root, '.cc-plugin');
export const jobsDir = (root) => path.join(stateDir(root), 'jobs');
export const jobDir = (root, id) => path.join(jobsDir(root), id);
const trashDir = (root) => path.join(stateDir(root), 'trash');
export const jobFile = (root, id, name) => path.join(jobDir(root, id), name);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const isValidId = (id) => typeof id === 'string' && ID_RE.test(id) && !id.includes('..');
const rnd = () => crypto.randomBytes(4).toString('hex');

export function newJobId() {
  return `task-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

// A symlink in the state directory would let us read, write or delete somewhere else (a `.cc-plugin`
// pointing at the repository root would have its `.gitignore` overwritten). Before touching anything,
// every part of the state directory that exists must be a real directory / regular file of ours.
export function guardState(root) {
  // D9: a checkout may carry its own `.cc-plugin/` (it is only self-ignored when untracked). Forged job
  // records can only arrive by being committed, so tracked content means we touch nothing in there.
  // Only "this is definitely not a git workspace" lets an unanswered check pass; any other failure
  // (non-zero exit, spawn error, output too large) stops the command.
  const tracked = spawnSync('git', ['ls-files', '-z', '--', ':(icase).cc-plugin'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (tracked.status === 0) {
    if (tracked.stdout) {
      throw new Error(
        `.cc-plugin/ contains files tracked by git (for example ${tracked.stdout.split('\0')[0]}). The plugin only ever creates untracked job records there, so this content came from the branch and is not trusted: it could be forged job records. The plugin refuses to read or change the state directory. Move .cc-plugin/ out of the repository to inspect it, or delete it from both the branch and the disk with \`git rm -r .cc-plugin\` (then remove what is left of the directory), and try again.`,
      );
    }
  } else if (!/not a git repository/i.test(tracked.stderr || '')) {
    throw new Error(`Could not check whether .cc-plugin/ is tracked by git (${(tracked.error?.message || tracked.stderr || `git exited with ${tracked.status}`).trim()}), so the plugin refuses to use the state directory. Fix the git problem and try again.`);
  }
  const check = (p, type) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    if (st.isSymbolicLink() || !(type === 'dir' ? st.isDirectory() : st.isFile())) {
      throw new Error(`${p} is ${st.isSymbolicLink() ? 'a symbolic link' : `not a ${type === 'dir' ? 'directory' : 'regular file'}`}; refusing to use it. Remove or rename it and try again.`);
    }
  };
  check(stateDir(root), 'dir');
  check(jobsDir(root), 'dir');
  check(trashDir(root), 'dir');
  check(path.join(stateDir(root), '.gitignore'), 'file');
}

const IGNORE_ALL = '*\n';
const readOrNull = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
};

// Publishes `.cc-plugin/.gitignore` whole or not at all: the content goes into a temp file first, which
// is linked into place (never overwriting). A file that exists with other content (a write that was
// interrupted by an older run) is repaired with an atomic rename; the directory is ours.
export function ensureState(root) {
  guardState(root);
  fs.mkdirSync(jobsDir(root), { recursive: true });
  guardState(root);
  const file = path.join(stateDir(root), '.gitignore');
  if (readOrNull(file) === IGNORE_ALL) return;
  const tmp = `${file}.tmp-${process.pid}-${rnd()}`;
  fs.writeFileSync(tmp, IGNORE_ALL, { flag: 'wx' });
  try {
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (readOrNull(file) !== IGNORE_ALL) fs.renameSync(tmp, file);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// The only place that creates a task directory (non-recursive on purpose).
export function createJobDir(root, id, captureRecorder) {
  ensureState(root);
  fs.mkdirSync(jobDir(root, id));
  if (captureRecorder) {
    fs.writeFileSync(jobFile(root, id, REVIEW_CAPTURE_FILE), JSON.stringify({ id, recorder: captureRecorder }) + '\n', { flag: 'wx' });
  }
}

// Never creates directories: throws ENOENT when the job was deleted.
export function writeFileOnce(root, id, name, data) {
  if (!isValidId(id) || !TASK_FILES.includes(name)) throw new Error('Invalid task file path.');
  guardState(root);
  assertJobDir(root, id);
  fs.writeFileSync(jobFile(root, id, name), data, { flag: 'wx' }); // wx never follows a link at the target
}

// Keep partial captures private and publish the material with the same write-once guarantee.
export async function writeReviewInput(root, id, capture) {
  if (!isValidId(id)) throw new Error('Invalid task file path.');
  guardState(root);
  assertJobDir(root, id);
  const file = jobFile(root, id, REVIEW_INPUT_FILE);
  const tmp = `${file}.tmp-${process.pid}-${rnd()}`;
  const fd = fs.openSync(tmp, 'ax');
  const opened = fs.fstatSync(fd);
  const stillOwned = () => {
    const named = lstatOrNull(tmp);
    return named?.isFile() && named.dev === opened.dev && named.ino === opened.ino;
  };
  try {
    await capture(fd);
    guardState(root);
    assertJobDir(root, id);
    if (!stillOwned()) throw new Error('Temporary review material was removed or replaced.');
    fs.linkSync(tmp, file);
  } finally {
    fs.closeSync(fd);
    if (stillOwned()) fs.rmSync(tmp, { force: true });
  }
}

// job.json: written exactly once by the launcher (temp file + rename).
export function writeJobRecord(root, id, record) {
  assertJobDir(root, id);
  const tmp = jobFile(root, id, `job.json.tmp-${process.pid}-${rnd()}`);
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(tmp, jobFile(root, id, 'job.json'));
}

// A task directory is ours only if it is a real directory (lstat does not follow a link).
const lstatOrNull = (p) => {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
};
const isRealDir = (p) => Boolean(lstatOrNull(p)?.isDirectory());
function assertJobDir(root, id) {
  if (!isRealDir(jobDir(root, id))) throw Object.assign(new Error(`Job directory ${id} is missing or not a real directory.`), { code: 'ENOENT' });
}

// Reads never follow links: the task directory must be a real directory and the file is opened with
// O_NOFOLLOW and must be a regular file. Anything else reads as "not there" (null).
export function withJobFile(root, id, name, read) {
  if (!isRealDir(jobDir(root, id))) return null;
  let fd;
  try {
    fd = fs.openSync(jobFile(root, id, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    return fs.fstatSync(fd).isFile() ? read(fd) : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function readJobFile(root, id, name) {
  return withJobFile(root, id, name, (fd) => fs.readFileSync(fd, 'utf8'));
}

function readJson(root, id, name) {
  try {
    const text = readJobFile(root, id, name);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

export const readFinal = (root, id) => readJson(root, id, 'final.json');
export const readRequest = (root, id) => readJson(root, id, 'request.json');

export const readText = (root, id, name) => readJobFile(root, id, name) ?? '';

// Modification time of a task file (evidence for when a crashed job ended), or null.
export function fileMtimeIso(root, id, name) {
  const st = isRealDir(jobDir(root, id)) ? lstatOrNull(jobFile(root, id, name)) : null;
  return st && st.isFile() ? st.mtime.toISOString() : null;
}

function gate() {
  const file = process.env.CC_PLUGIN_TEST_HOLD_FINAL; // test hook: pause before link()
  if (!file) return;
  fs.writeFileSync(`${file}.waiting-${process.pid}`, '');
  while (!fs.existsSync(file)) sleepSync(20);
}

// Create final.json exactly once. Returns { ok: true } or { ok: false, reason: 'exists'|'gone' }.
export function writeFinal(root, id, final) {
  if (!isRealDir(jobDir(root, id))) return { ok: false, reason: 'gone' };
  const target = jobFile(root, id, 'final.json');
  const tmp = jobFile(root, id, `final.json.tmp-${process.pid}-${rnd()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(final, null, 2) + '\n', { flag: 'wx' });
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, reason: 'gone' };
    throw err;
  }
  try {
    gate();
    fs.linkSync(tmp, target);
    return { ok: true };
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: false, reason: 'exists' };
    if (err.code === 'ENOENT') return { ok: false, reason: 'gone' };
    throw err;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // directory already gone or tmp removed
    }
  }
}

// --- reading task records (D9: everything under .cc-plugin/ is untrusted) --------------------------

const KINDS = new Set(['review', 'adversarial-review', 'rescue']);
const FINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'unknown']);
const TASK_FILES = ['job.json', 'final.json', 'request.json', 'events.jsonl', 'stderr.log', REVIEW_INPUT_FILE, REVIEW_CAPTURE_FILE];
// null: the start time could not be read when the job was recorded (a sandbox may forbid ps)
const lstartOk = (v) => v === null || (typeof v === 'string' && v.trim() !== '');
const pidOk = (v) => Number.isInteger(v) && v > 1;

// Why a parsed job.json cannot be trusted, or null.
export function jobRecordProblem(id, job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return 'job.json is not an object';
  if (job.id !== id) return 'job.json id does not match its directory';
  if (!KINDS.has(job.kind)) return `unknown kind ${JSON.stringify(job.kind)}`;
  const r = job.recorder;
  if (!r || typeof r !== 'object' || !pidOk(r.pid) || !lstartOk(r.lstart)) return 'invalid recorder process';
  const g = job.group;
  if (g != null && (typeof g !== 'object' || !pidOk(g.pgid) || !lstartOk(g.lstart))) return 'invalid process group';
  return null;
}

// -> { rec } | { invalid: reason } | { missing: true }. A task directory without job.json is a launch in
// progress, not an invalid record.
function loadOne(root, id) {
  const dirSt = lstatOrNull(jobDir(root, id));
  if (!dirSt) return { missing: true };
  if (!dirSt.isDirectory()) return { invalid: 'the task directory is a symbolic link or not a directory' };
  for (const name of TASK_FILES) {
    const st = lstatOrNull(jobFile(root, id, name));
    if (st && !st.isFile()) return { invalid: `${name} is a symbolic link or not a regular file` };
  }
  const text = readJobFile(root, id, 'job.json');
  if (text === null) return { missing: true };
  let job;
  try {
    job = JSON.parse(text);
  } catch {
    return { invalid: 'job.json is not valid JSON' };
  }
  const problem = jobRecordProblem(id, job);
  if (problem) return { invalid: problem };
  const finalText = readJobFile(root, id, 'final.json');
  let final = null;
  if (finalText !== null) {
    try {
      final = JSON.parse(finalText);
    } catch {
      return { invalid: 'final.json is not valid JSON' };
    }
    if (!final || typeof final !== 'object' || !FINAL_STATES.has(final.status)) return { invalid: 'final.json has an unknown state' };
  }
  return { rec: { id, job, final } };
}

function scan(root) {
  guardState(root);
  let names;
  try {
    names = fs.readdirSync(jobsDir(root));
  } catch (err) {
    if (err.code === 'ENOENT') return { valid: [], invalid: [], unregistered: [] };
    throw err; // an unreadable jobs directory is an error, not "no jobs"
  }
  const valid = [];
  const invalid = [];
  const unregistered = [];
  for (const id of names) {
    if (!isValidId(id)) continue;
    const one = loadOne(root, id);
    if (one.rec) valid.push(one.rec);
    else if (one.invalid) invalid.push({ id, reason: one.invalid });
    else unregistered.push(id);
  }
  valid.sort((a, b) => (a.job.startedAt < b.job.startedAt ? 1 : a.job.startedAt > b.job.startedAt ? -1 : 0));
  return { valid, invalid, unregistered };
}

// Valid records only: invalid ones never take part in cancel, cleanup, retention or resume.
export const listJobs = (root) => scan(root).valid;
export const listInvalidJobs = (root) => scan(root).invalid;

export function getJob(root, id) {
  if (!isValidId(id)) return null;
  guardState(root);
  return loadOne(root, id).rec ?? null;
}

// Reason why job `id` is an invalid record, or null (valid or absent).
export function invalidReason(root, id) {
  if (!isValidId(id)) return null;
  guardState(root);
  return loadOne(root, id).invalid ?? null;
}

// Atomic delete: rename out of the way first, so late writers fail with ENOENT.
export function removeJob(root, id, canRemove) {
  guardState(root);
  fs.mkdirSync(trashDir(root), { recursive: true });
  const dest = path.join(trashDir(root), `${id}-${rnd()}`);
  if (canRemove && !canRemove()) return false;
  try {
    fs.renameSync(jobDir(root, id), dest);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  fs.rmSync(dest, { recursive: true, force: true });
  return true;
}

function captureOnly(root, id, pid) {
  const dir = jobDir(root, id);
  let names;
  try {
    if (!isRealDir(dir)) return false;
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
    throw err;
  }
  const temporary = new RegExp(`^review-input\\.txt\\.tmp-${pid}-[0-9a-f]{8}$`);
  const captureFiles = names.includes(REVIEW_CAPTURE_FILE) && names.every((name) =>
    (name === REVIEW_CAPTURE_FILE || name === REVIEW_INPUT_FILE || temporary.test(name))
      && lstatOrNull(path.join(dir, name))?.isFile());
  // A request or logs indicate a possible handoff. For a capture-only directory the old recorder
  // cannot write again, but it could have registered the job just before the liveness check.
  return captureFiles && !lstatOrNull(jobFile(root, id, 'job.json'));
}

function pruneInterruptedCapture(root, id) {
  const capture = readJson(root, id, REVIEW_CAPTURE_FILE);
  const recorder = capture?.recorder;
  if (capture?.id !== id || !pidOk(recorder?.pid) || !lstartOk(recorder.lstart) || !recorderExited(recorder)) return false;
  return removeJob(root, id, () => captureOnly(root, id, recorder.pid));
}

// Keep the newest MAX_FINISHED_JOBS jobs that have a final state and no process.
// `hasProcess(rec)` checks the worker group for registered jobs.
export function pruneFinished(root, hasProcess, keep = MAX_FINISHED_JOBS) {
  const { valid, unregistered } = scan(root);
  const finished = valid.filter((r) => r.final && !hasProcess(r));
  finished.sort((a, b) => (a.final.endedAt < b.final.endedAt ? 1 : a.final.endedAt > b.final.endedAt ? -1 : 0));
  const removed = [];
  for (const rec of finished.slice(keep)) if (removeJob(root, rec.id)) removed.push(rec.id);
  for (const id of unregistered) if (pruneInterruptedCapture(root, id)) removed.push(id);
  return removed;
}

// Session filter: no CODEX_THREAD_ID means no filtering.
export function forSession(recs, threadId = process.env.CODEX_THREAD_ID) {
  return threadId ? recs.filter((r) => r.job.threadId === threadId) : recs;
}
