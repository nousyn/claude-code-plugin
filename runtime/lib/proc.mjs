// Process helpers: start-time lookup, process-group ownership check, group kill.
import { spawnSync } from 'node:child_process';

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `ps -o lstart=` prints e.g. "Thu Dec 17 17:12:49 2026" (second resolution, padded with
// spaces). Returns null when ps fails or the process does not exist.
export function startTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, // lstart is printed in local time: pin it so every caller agrees
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout.trim().replace(/\s+/g, ' ') || null;
}

// Every signal goes through here. CC_PLUGIN_TEST_PROBE_EPERM ('*' or comma-separated pids/pgids) is a test
// hook that makes the host sandbox's behaviour observable: a process outside a seatbelt sandbox answers
// EPERM to a pid probe, ESRCH to a group probe, and EPERM to a real signal.
function sysKill(target, sig) {
  const hook = process.env.CC_PLUGIN_TEST_PROBE_EPERM;
  if (hook && (hook === '*' || hook.split(',').includes(String(Math.abs(target))))) {
    throw Object.assign(new Error('kill EPERM'), { code: target > 0 || sig !== 0 ? 'EPERM' : 'ESRCH' });
  }
  return process.kill(target, sig);
}

function isZombie(pid) {
  const res = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return !res.error && res.status === 0 && res.stdout.trim().startsWith('Z');
}

// 'alive' | 'gone' | 'blocked'. Only ESRCH confirms that a valid PID is gone. Permission errors and
// other inconclusive probes count as blocked.
export function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'gone';
  try {
    sysKill(pid, 0);
    return 'alive';
  } catch (err) {
    return err.code === 'ESRCH' ? 'gone' : 'blocked';
  }
}

export const pidExists = (pid) => probePid(pid) !== 'gone';

// The recorded process exists but this process may not probe it (EPERM).
export const recorderBlocked = (rec) => Boolean(rec) && probePid(rec.pid) === 'blocked';

// Describe a process as recorded in job.json: its pid plus start time.
export function describeProcess(pid) {
  return { pid, lstart: startTime(pid) };
}

function recorderPidReused(rec) {
  if (rec.lstart == null) return false;
  const t = startTime(rec.pid);
  return t !== null && t !== rec.lstart;
}

// A probe denied by the host or an unreadable start time cannot prove that a writer exited.
export function recorderExited(rec) {
  const state = probePid(rec.pid);
  return state === 'gone' || (state === 'alive' && recorderPidReused(rec));
}

// The process that is responsible for writing the final state is still the same process.
export function recorderAlive(rec) {
  return Boolean(rec && pidExists(rec.pid) && !recorderPidReused(rec));
}

// Does this process group belong to the recorded task? Same as the reference projects, plus pid-reuse
// protection (D7). 'owned' | 'none' | 'blocked':
//   none     no live members, or the leader's start time is readable on both sides and differs (id reused)
//   owned    the leader is gone but members remain, or the leader is alive and its start time matches, or
//            either start time cannot be read (a sandbox that forbids `ps`, or an older record)
//   blocked  a probe was answered EPERM: something is there but this process may not touch it. It counts
//            as still running; nothing may be signalled and nothing concluded (D2/D8 sandbox).
// pgid 0 and 1 (and negatives) must never reach process.kill(-pgid): that would signal our own group or
// every process of the user.
const validGroup = (group) => Boolean(group) && Number.isInteger(group.pgid) && group.pgid > 1;

export function groupState(group) {
  if (!validGroup(group)) return 'none';
  const leader = probePid(group.pgid);
  try {
    sysKill(-group.pgid, 0);
  } catch (err) {
    // macOS answers EPERM for a group whose only member is a zombie: that one is finished, ask ps
    if (err.code === 'EPERM') return leader === 'alive' && isZombie(group.pgid) ? 'none' : 'blocked';
    // ESRCH for the group: a sandbox answers that even when the leader exists, so ask about the leader
    return leader === 'blocked' ? 'blocked' : 'none';
  }
  if (leader === 'blocked') return 'blocked';
  if (leader === 'gone') return 'owned';
  const now = startTime(group.pgid);
  if (now === null || typeof group.lstart !== 'string' || group.lstart.trim() === '') return 'owned';
  return now === group.lstart ? 'owned' : 'none';
}

export const ownsGroup = (group) => groupState(group) === 'owned';

// The only place that signals a process group: it does so only for a group we own. An EPERM from the
// signal itself is thrown (code EPERM) so that no caller mistakes it for "already gone".
export function signalGroup(group, signal) {
  if (!ownsGroup(group)) return false;
  try {
    sysKill(-group.pgid, signal);
    return true;
  } catch (err) {
    if (err.code === 'EPERM') throw err;
    return false; // group vanished between check and signal
  }
}

async function waitGone(group, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (groupState(group) === 'none') return true;
    await sleep(50);
  }
  return groupState(group) === 'none';
}

// SIGTERM, wait, SIGKILL, wait. Resolves true when no owned process remains.
// CC_PLUGIN_TEST_KILL_FAIL_PGIDS (comma-separated pgids) makes the kill a no-op: test hook.
export async function killGroup(group, { termWaitMs = 3000, killWaitMs = 2000 } = {}) {
  if (group !== null && group !== undefined && !validGroup(group)) return false; // a malformed record is a failure, never "nothing to kill"
  const state = groupState(group);
  if (state === 'none') return true;
  if (state === 'blocked') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  const failing = (process.env.CC_PLUGIN_TEST_KILL_FAIL_PGIDS || '').split(',');
  if (failing.includes(String(group.pgid)) || failing.includes('*')) return false;
  signalGroup(group, 'SIGTERM');
  if (await waitGone(group, termWaitMs)) return true;
  signalGroup(group, 'SIGKILL');
  return waitGone(group, killWaitMs);
}
