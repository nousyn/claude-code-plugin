// Job state logic shared by every command (design D7): one `inspect`, cancel, resume lookup.
import { groupState, killGroup, recorderAlive, recorderBlocked } from './proc.mjs';
import { judge, parseEvents, resultEvent, sessionEstablished } from './judge.mjs';
import * as store from './store.mjs';

export const nowIso = () => new Date().toISOString();

export function makeFinal(verdict, extra = {}) {
  return { ...verdict, endedAt: nowIso(), ...extra };
}

export const eventsOf = (root, id) => parseEvents(store.readText(root, id, 'events.jsonl'));

// status: running | completed | failed | cancelled | unknown. `hasProcess` is independent:
// it says the task's process group still has live members that belong to it.
// Returns null when the job vanished while inspecting.
export function inspect(root, rec) {
  const hasProcess = groupState(rec.job.group) !== 'none'; // 'blocked' (EPERM) is still there: no conclusions
  let final = rec.final ?? store.readFinal(root, rec.id);
  if (!final) {
    if (recorderAlive(rec.job.recorder) || hasProcess) return { ...rec, final: null, status: 'running', hasProcess };
    // Nobody can write the final state any more: decide from the event log (no exit code known).
    const events = eventsOf(root, rec.id);
    const verdict = judge({ events, stderr: store.readText(root, rec.id, 'stderr.log') });
    store.writeFinal(root, rec.id, makeFinal(verdict, { endedAt: evidenceEndTime(root, rec, events) }));
    final = store.readFinal(root, rec.id);
    if (!final) return null;
  }
  return { ...rec, final, status: final.status, hasProcess };
}

// When a crashed job really ended, from evidence: the result event's own timestamp, else the last write to
// events.jsonl, else the start time. Only without any of these is it the time of this inspection; using
// that always would reorder resume / result / retention by when somebody happened to look.
function evidenceEndTime(root, rec, events) {
  const stamp = resultEvent(events)?.timestamp;
  if (typeof stamp === 'string' && !Number.isNaN(Date.parse(stamp))) return new Date(stamp).toISOString();
  return store.fileMtimeIso(root, rec.id, 'events.jsonl') ?? rec.job.startedAt ?? nowIso();
}

export const isActive = (r) => r.status === 'running' || r.hasProcess;

export function inspectAll(root, recs = store.listJobs(root)) {
  return recs.map((r) => inspect(root, r)).filter(Boolean);
}

export function retention(root) {
  return store.pruneFinished(root, (r) => groupState(r.job.group) !== 'none');
}

const blockedResult = (rec) => ({
  ok: false,
  error: `Cannot reach the processes of job ${rec.id}: this process is not allowed to signal them (a sandbox around it?). Nothing was signalled and nothing was recorded. Run \`cancel ${rec.id}\` again with escalated permissions.`,
});

// Terminate: record `cancelled` if nothing was recorded yet, then kill the owned process group.
// An existing final state is never changed.
export async function cancelJob(root, rec) {
  // A sandbox around us (EPERM on a probe) cannot tell us anything and cannot signal: say so before
  // anything is recorded, so the real result of a job that is still running is not lost.
  if (groupState(rec.job.group) === 'blocked' || (recorderBlocked(rec.job.recorder) && !store.readFinal(root, rec.id))) return blockedResult(rec);
  const info = inspect(root, rec);
  if (!info) return { ok: false, error: `Job ${rec.id} no longer exists.` };
  if (!isActive(info)) return { ok: false, error: `Job ${rec.id} is not running (status: ${info.status}).` };
  // Whether *we* recorded `cancelled` is decided by writeFinal, not by the earlier inspect: the job may
  // have finished in between, and then its own final state stands.
  let recorded = false;
  let known = info.final; // the last final state we have seen; used if the record disappears during the kill
  if (!info.final) {
    const cancelled = makeFinal({ status: 'cancelled', reason: 'Cancelled by user.' });
    const w = store.writeFinal(root, rec.id, cancelled);
    if (!w.ok && w.reason === 'gone') return { ok: false, error: `Job ${rec.id} no longer exists.` };
    recorded = w.ok;
    known = w.ok ? cancelled : store.readFinal(root, rec.id);
  }
  let killed;
  try {
    killed = await killGroup(rec.job.group);
  } catch (err) {
    if (err.code === 'EPERM') return blockedResult(rec);
    throw err;
  }
  const after = store.readFinal(root, rec.id);
  const cleaned = after === null; // retention removed the record meanwhile
  const status = (after ?? known)?.status;
  if (!killed) {
    return {
      ok: false,
      status,
      cleaned,
      error: `Could not terminate the processes of job ${rec.id}; it keeps state "${status ?? 'unknown'}"${cleaned ? ' (its record was cleaned up concurrently)' : ''}. Try \`cancel ${rec.id}\` again.`,
    };
  }
  return { ok: true, status, hadFinal: !recorded, cleaned };
}

// Session id that `claude --resume` can continue, or null.
export function resumableSession(root, info) {
  if (info.job.kind !== 'rescue' || !info.final) return null;
  const events = eventsOf(root, info.id);
  return sessionEstablished(events) ? resultEvent(events).session_id : null;
}

const endedKey = (r) => `${r.final.endedAt}|${r.job.startedAt}`;

// Rescue jobs of this session in this workspace: busy (running or still has processes)
// blocks resuming; otherwise the newest-finished resumable one is the candidate.
export function resumeState(root, threadId = process.env.CODEX_THREAD_ID) {
  const rescues = inspectAll(root, store.forSession(store.listJobs(root), threadId)).filter((r) => r.job.kind === 'rescue');
  const busy = rescues.filter(isActive);
  if (busy.length) return { busy, candidate: null };
  const candidates = rescues
    .map((r) => ({ r, sessionId: resumableSession(root, r) }))
    .filter((c) => c.sessionId)
    .sort((a, b) => (endedKey(a.r) < endedKey(b.r) ? 1 : -1));
  const best = candidates[0];
  return { busy: [], candidate: best ? { id: best.r.id, sessionId: best.sessionId, job: best.r.job, final: best.r.final } : null };
}
