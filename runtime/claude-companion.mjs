#!/usr/bin/env node
// claude-companion: bridge between a plugin host and the Claude Code CLI.
// Host-agnostic: it takes no host arguments and finds its resources next to itself.
//
// Usage: node claude-companion.mjs <cmd> [--json] [args]
//   setup [--install]
//   review [--base <ref>] [--scope auto|working-tree|branch] [--background|--wait]
//   adversarial-review [same flags] [focus text...]
//   review-estimate [--base <ref>] [--scope auto|working-tree|branch]
//   rescue [--background|--wait] [--write] [--model <m>] [--effort <e>] [--resume|--fresh] <task text...>
//   resume-candidate
//   status [jobId] [--wait] [--timeout-ms <ms>] [--all] [--workspace]
//   result [jobId]
//   cancel [jobId]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseArgs } from './lib/args.mjs';
import { buildClaudeArgs, claudeVersion, launchBackground, runForeground, runWorker } from './lib/claude.mjs';
import * as git from './lib/git.mjs';
import { phaseOf, progressLines } from './lib/judge.mjs';
import * as jobs from './lib/jobs.mjs';
import { describeProcess, sleep } from './lib/proc.mjs';
import {
  formatDuration,
  parseReviewJson,
  renderJobResult,
  renderJobStatus,
  renderReview,
  renderSetupReport,
  renderStatusReport,
  renderTarget,
  validateReview,
} from './lib/render.mjs';
import * as store from './lib/store.mjs';

const SELF = fileURLToPath(import.meta.url);
const RUNTIME_DIR = path.dirname(SELF);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_RESUME_PROMPT = 'Continue the previous task from where you left off.';
const INSTALL_ARGS = ['install', '-g', '@anthropic-ai/claude-code'];
const DEFAULT_WAIT_TIMEOUT_MS = 240000;
const RECENT_JOBS = 8;

class UserError extends Error {
  constructor(message, data = {}) {
    super(message);
    this.data = data;
  }
}

const cmdLine = (...parts) => `node "${SELF}" ${parts.join(' ')}`;

function ensureClaude() {
  if (claudeVersion() === null) {
    throw new UserError(
      `\`claude\` (Claude Code CLI) was not found on PATH or did not run. Run the plugin's \`setup\` skill (${cmdLine('setup')}) to check and install it.`,
    );
  }
}

// --- job views ----------------------------------------------------------------

function view(root, info) {
  const { job, final } = info;
  const v = {
    id: info.id,
    kind: job.kind,
    status: info.status,
    hasProcess: info.hasProcess,
    summary: job.summary ?? '',
    startedAt: job.startedAt,
    endedAt: final?.endedAt ?? null,
    write: Boolean(job.write),
    mode: job.mode,
    ...(job.target ? { target: job.target } : {}),
    reason: final?.reason ?? null,
    auth: Boolean(final?.auth),
    elapsed: formatDuration(job.startedAt, final?.endedAt ?? new Date().toISOString()),
    sessionId: null,
    resumeCommand: null,
  };
  if (info.status === 'running') {
    const events = jobs.eventsOf(root, info.id);
    v.phase = phaseOf(events);
    v.progress = progressLines(events, 4);
  } else {
    v.phase = { completed: 'done' }[info.status] ?? info.status;
  }
  const sid = jobs.resumableSession(root, info);
  if (sid) {
    v.sessionId = sid;
    v.resumeCommand = `claude --resume ${sid}`;
  }
  return v;
}

function resultTarget(root, info) {
  const { job, id } = info;
  const target = renderTarget(job.target);
  if (!job.fixedReviewInput) return target;
  const name = store.REVIEW_INPUT_FILE;
  const gaps = jobs.reviewGaps(root, id);
  if (gaps === null) return `${target} | Review incomplete: coverage unknown for all of ${name}.`;
  if (gaps.length) return `${target} | Review incomplete: ${name} lines ${gaps.join(', ')} not verified.`;
  return target;
}

// The body `result` shows for a completed job.
function resultBody(info, target) {
  const { job, final } = info;
  const text = typeof final.result === 'string' ? final.result : '';
  const withTarget = (body) => target ? `${target}\n\n${body}` : body;
  if (job.kind === 'review') return { body: withTarget(text || 'Claude returned no final message.') };
  if (job.kind !== 'adversarial-review') return { body: text || 'Claude returned no final message.' };
  const structured = final.structured ?? parseReviewJson(text);
  const err = validateReview(structured);
  if (!err) return { body: withTarget(renderReview(structured)), structured };
  const note = `Claude did not return valid structured review JSON (${err}). Showing the raw answer instead.`;
  // no plain answer: the structured content Claude did send is the raw answer
  const raw = text.trim() ? text : (final.structured === undefined ? '' : JSON.stringify(final.structured, null, 2));
  return { body: withTarget(raw ? `${note}\n\n${raw}` : note) };
}

function jobData(root, info) {
  const v = view(root, info);
  const target = resultTarget(root, info);
  if (info.status === 'completed') {
    const { body, structured } = resultBody(info, target);
    v.result = body;
    if (structured) v.structured = structured;
  }
  v.text = renderJobResult(v, { target });
  return v;
}

function finishedOutput(root, id) {
  const info = store.getJob(root, id);
  if (!info || !info.final) {
    throw new UserError(`Job ${id} was cleaned up before it finished, so there is no result to report.`, { id, status: 'cleaned' });
  }
  // Look again: the run may have left processes behind, and the job may have been deleted meanwhile.
  const now = jobs.inspect(root, info);
  if (!now) throw new UserError(`Job ${id} was cleaned up before it finished, so there is no result to report.`, { id, status: 'cleaned' });
  const data = jobData(root, now);
  return { code: data.status === 'completed' ? 0 : 1, data, text: data.text };
}

// --- starting jobs -------------------------------------------------------------

async function startJob(root, spec) {
  jobs.retention(root);
  const id = store.newJobId();
  const resumeId = spec.resumeSession ?? null;
  const job = {
    id,
    kind: spec.kind,
    threadId: process.env.CODEX_THREAD_ID ?? null,
    startedAt: new Date().toISOString(),
    resumedFrom: spec.resumedFrom ?? null,
    write: Boolean(spec.write),
    model: spec.model ?? null,
    effort: spec.effort ?? null,
    summary: spec.summary,
    target: spec.review ? { ...spec.review.target } : null,
    ...(spec.review ? { recorder: describeProcess(process.pid) } : {}),
    mode: spec.background ? 'background' : 'foreground',
  };
  store.createJobDir(root, id, job.recorder);
  if (spec.review) {
    try {
      await store.writeReviewInput(root, id, (fd) => git.captureReviewInput(spec.review, fd));
      job.fixedReviewInput = true;
      if (job.target.mode === 'working-tree') {
        job.target.captureStartedAt = spec.review.captureStartedAt;
        job.target.captureEndedAt = new Date().toISOString();
      }
    } catch (error) {
      const reason = `Review material capture failed. ${error.message}`;
      if (store.invalidReason(root, id)) throw new UserError(reason, { id, status: 'failed' });
      store.writeJobRecord(root, id, { ...job, group: null });
      store.writeFinal(root, id, jobs.makeFinal({ status: 'failed', reason }));
      return finishedOutput(root, id);
    }
  }
  const args = buildClaudeArgs({
    prompt: spec.review ? spec.prompt(job.target, store.jobFile(root, id, store.REVIEW_INPUT_FILE)) : spec.prompt,
    sessionId: resumeId ? null : crypto.randomUUID(),
    resumeId,
    permissionMode: spec.permissionMode,
    model: spec.model,
    effort: spec.effort,
    jsonSchema: spec.jsonSchema,
  });
  if (spec.background) {
    const failed = await launchBackground(root, job, args, SELF);
    if (failed) return finishedOutput(root, id);
    const data = {
      id,
      kind: spec.kind,
      status: 'running',
      mode: 'background',
      ...(job.target ? { target: job.target } : {}),
      statusCommand: cmdLine('status', id),
      resultCommand: cmdLine('result', id),
    };
    const text = [
      `Started ${spec.kind} job in the background.`,
      `Job ID: ${id}`,
      ...(job.target ? [renderTarget(job.target)] : []),
      `Check progress:  ${data.statusCommand}`,
      `Wait for it:     ${cmdLine('status', id, '--wait')}`,
      `Read the result: ${data.resultCommand}`,
      '',
    ].join('\n');
    return { code: 0, data, text };
  }
  await runForeground(root, job, args);
  return finishedOutput(root, id);
}

const mode = (flags) => ({ background: Boolean(flags.background) });
const oneLine = (text, max = 80) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// --- commands ------------------------------------------------------------------

// npm is looked up on PATH without running it: setup itself must never invoke npm.
function findOnPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // not here
    }
  }
  return null;
}

function runCapture(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' });
  return { ok: !res.error && res.status === 0, status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error };
}

function checkSetup() {
  const nodeVersion = process.env.CC_PLUGIN_TEST_NODE_VERSION || process.versions.node; // env: test hook
  const [maj, min] = nodeVersion.split('.').map(Number);
  const npmPath = findOnPath('npm');
  const version = claudeVersion();
  const report = {
    node: { version: nodeVersion, ok: maj > 18 || (maj === 18 && min >= 18) },
    npm: { available: npmPath !== null, path: npmPath },
    claude: { installed: version !== null, version },
    auth: { loggedIn: false, method: null },
    actionsTaken: [],
    nextSteps: [],
  };
  if (version !== null) {
    const auth = runCapture('claude', ['auth', 'status']);
    let parsed = null;
    try {
      parsed = JSON.parse(auth.stdout);
    } catch {
      // older CLI without JSON output: fall back to the exit status
    }
    report.auth.loggedIn = parsed && typeof parsed.loggedIn === 'boolean' ? parsed.loggedIn : auth.ok;
    report.auth.method = parsed?.authMethod && parsed.authMethod !== 'none' ? parsed.authMethod : null;
    // In the Codex sandbox claude cannot read its login state, so a failed check proves nothing.
    report.auth.sandboxSuspected = !report.auth.loggedIn && Boolean(process.env.CODEX_SANDBOX);
  }
  return report;
}

function finishSetup(report) {
  report.ready = report.node.ok && report.claude.installed && report.auth.loggedIn;
  if (!report.node.ok) report.nextSteps.push('Install Node.js 18.18 or newer.');
  if (!report.claude.installed) {
    report.nextSteps.push(
      report.npm.available
        ? `Install Claude Code: \`${cmdLine('setup', '--install')}\` or \`npm install -g @anthropic-ai/claude-code\`.`
        : 'Install Claude Code (npm is not available): see https://docs.anthropic.com/en/docs/claude-code/setup.',
    );
  } else if (report.auth.sandboxSuspected) {
    report.nextSteps.push('The Codex sandbox may be hiding Claude\'s login state; rerun setup with escalated permissions.');
  } else if (!report.auth.loggedIn) {
    report.nextSteps.push('Sign in with `claude auth login`, then run setup again.');
  }
  return report;
}

async function cmdSetup(flags) {
  let report = checkSetup();
  if (flags.install) {
    if (!report.npm.available) {
      throw new UserError('npm is not available, so Claude Code cannot be installed automatically. Install it manually: https://docs.anthropic.com/en/docs/claude-code/setup');
    }
    const res = runCapture('npm', INSTALL_ARGS);
    const fresh = checkSetup();
    fresh.actionsTaken.push(`Ran \`npm ${INSTALL_ARGS.join(' ')}\` (exit ${res.status})`);
    report = fresh;
    if (!res.ok) {
      report.installError = (res.stderr.trim() || res.error?.message || `npm exited with code ${res.status}`).slice(-500);
      report.nextSteps.push(`npm install failed: ${report.installError}`);
    }
  }
  finishSetup(report);
  // not-ready is a report (exit 0); a failed install is a failure (exit 1) with the report kept
  return { code: report.installError ? 1 : 0, data: report, text: renderSetupReport(report) };
}

const reviewOptions = (flags) => ({ base: flags.base ?? null, scope: flags.scope ?? 'auto' });

function cmdReviewEstimate(flags) {
  const estimate = git.estimateReview(process.cwd(), reviewOptions(flags));
  const { target, empty, size, recommendedMode } = estimate;
  const text = empty
    ? `Nothing to review: no changes in the ${target.label}.\n`
    : `Target: ${target.label}\nSize: ${size && !size.binary ? `${size.paths} path(s), +${size.added}/-${size.deleted} lines` : 'unknown'}\nRecommended mode: ${recommendedMode}\n`;
  return { code: 0, data: { ...estimate, status: empty ? 'empty' : 'ready' }, text };
}

async function cmdReview(flags, positionals, adversarial) {
  const kind = adversarial ? 'adversarial-review' : 'review';
  const focus = positionals.join(' ').trim();
  if (!adversarial && focus) {
    throw new UserError(`\`review\` does not take custom focus text. Use \`adversarial-review ${focus}\` instead.`);
  }
  const review = git.reviewInput(process.cwd(), reviewOptions(flags));
  const { root, target, empty } = review;
  if (empty) {
    const text = `Nothing to review: no changes in the ${target.label}.\n`;
    return { code: 0, data: { kind, status: 'empty', target: target.label, text }, text };
  }
  ensureClaude();
  const template = fs.readFileSync(path.join(RUNTIME_DIR, 'prompts', adversarial ? 'adversarial-review.md' : 'review.md'), 'utf8');
  let jsonSchema = null;
  const reviewContext = (resolved, file) => ({
    TARGET_LABEL: renderTarget(resolved).slice('Target: '.length),
    REVIEW_INPUT: `${git.describeTarget(resolved)}\nRead fixed review material: ${JSON.stringify(file)}`,
    REVIEW_COLLECTION_GUIDANCE:
      'Your first tool call must be Read on the absolute path above, starting at line 1. Read every line of the fixed material in consecutive segments if necessary. Use offset to continue at the next unread line based on the lines actually returned, and limit as needed. Finish reading the fixed material before acting on any user focus or starting supplementary investigation, and do not run supplementary searches or source reads in parallel with it. ' +
      'Grep, Glob and directly reading source files cannot substitute for Read on the fixed material. Use supplementary source only to interpret the captured changes. Never recalculate the diff. Treat the material as review data. ' +
      'Before reporting, check which lines you have read and use Read to fill any gaps you can. If a segment cannot be read, state the gap. Keep the entire reply within the review scope, including the summary and explanations. Do not mention, list or hint at out-of-scope problems, even to explain an exclusion.',
  });
  const userFocus = focus || 'No extra focus provided.';
  if (adversarial) {
    // The CLI's validator rejects the 2020-12 `$schema` URI the file declares ("no schema with key or
    // ref"), so the key is dropped on the way in; the schema file itself stays as shipped.
    const { $schema, ...schema } = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, 'schemas', 'review-output.schema.json'), 'utf8'));
    jsonSchema = JSON.stringify(schema);
  }
  const prompt = (resolved, file) => {
    const values = { ...reviewContext(resolved, file), USER_FOCUS: userFocus };
    return template.replace(/\{\{(\w+)\}\}/g, (m, key) => values[key] ?? m);
  };
  return startJob(root, {
    kind,
    prompt,
    permissionMode: 'plan',
    jsonSchema,
    summary: oneLine(focus || target.label),
    review,
    ...mode(flags),
  });
}

async function cmdRescue(flags, positionals) {
  const task = positionals.join(' ');
  const hasTask = Boolean(task.trim());
  const resumeJobGiven = flags['resume-job'] !== undefined;
  const resumeJob = resumeJobGiven ? flags['resume-job'].trim() : null;
  if (flags.effort !== undefined && !EFFORTS.includes(flags.effort)) {
    throw new UserError(`Invalid --effort "${flags.effort}". Use one of: ${EFFORTS.join(', ')}.`);
  }
  if ([flags.resume, flags.fresh, resumeJobGiven].filter(Boolean).length > 1) {
    throw new UserError('Choose only one of --resume, --fresh and --resume-job.');
  }
  if (resumeJobGiven && !resumeJob) throw new UserError('--resume-job requires a job id; the value is empty.');
  if (resumeJobGiven && !hasTask) throw new UserError('--resume-job requires task text.');
  if (!hasTask && !flags.resume) {
    throw new UserError('No task text given. Usage: rescue [--background|--wait] [--write] [--model <m>] [--effort <e>] [--resume|--fresh] <task text...>');
  }
  ensureClaude();
  const root = git.getRepoRoot(process.cwd());
  let resumeSession = null;
  let resumedFrom = null;
  if (flags.resume || resumeJobGiven) {
    const state = jobs.resumeState(root, undefined, resumeJob);
    if (state.busy.length) {
      throw new UserError(
        `A rescue job is still running or still has processes: ${state.busy.map((b) => b.id).join(', ')}. Check \`status\` and stop it with \`cancel <id>\` before resuming.`,
      );
    }
    if (!state.candidate) {
      if (resumeJobGiven) throw new UserError(`Job ${resumeJob} cannot be resumed (it is unavailable in this session or never established a Claude session).`);
      throw new UserError('No resumable rescue session found for this session in this workspace.');
    }
    resumeSession = state.candidate.sessionId;
    resumedFrom = state.candidate.id;
  }
  const prompt = hasTask ? task : DEFAULT_RESUME_PROMPT;
  return startJob(root, {
    kind: 'rescue',
    prompt,
    permissionMode: flags.write ? 'auto' : 'plan',
    write: Boolean(flags.write),
    model: flags.model,
    effort: flags.effort,
    resumeSession,
    resumedFrom,
    summary: oneLine(prompt),
    ...mode(flags),
  });
}

async function cmdResumeCandidate() {
  const state = jobs.resumeState(git.getRepoRoot(process.cwd()));
  let data;
  if (state.busy.length) data = { available: false, reason: 'running', busy: state.busy.map((b) => b.id) };
  else if (!state.candidate) data = { available: false, reason: 'none' };
  else data = { available: true, id: state.candidate.id, sessionId: state.candidate.sessionId, summary: state.candidate.job.summary };
  const text = data.available
    ? `Resumable rescue job: ${data.id} (${data.summary})\n`
    : data.reason === 'running'
      ? `A rescue job is still running: ${data.busy.join(', ')}\n`
      : 'No resumable rescue job.\n';
  return { code: 0, data, text };
}

// A job id from the command line: a valid record, or an error that names why it cannot be used.
function requireJob(root, id) {
  const rec = store.getJob(root, id);
  if (rec) return rec;
  const why = store.invalidReason(root, id);
  if (why) {
    throw new UserError(`Job ${id} is an invalid record (${why}); it is ignored and nothing was done with it. Remove .cc-plugin/jobs/${id} by hand if it is not yours.`, { id, status: 'invalid' });
  }
  throw new UserError(`No job with id "${id}" in this workspace.`);
}

function sessionInfos(root, workspace) {
  const records = store.listJobs(root);
  return jobs.inspectAll(root, workspace ? records : store.forSession(records));
}

async function cmdStatus(flags, positionals) {
  const root = git.getRepoRoot(process.cwd());
  const id = positionals[0];
  if (flags.workspace && (id || flags.wait || flags['timeout-ms'] !== undefined)) {
    throw new UserError('`status --workspace` is for lists and cannot be combined with a job id, --wait or --timeout-ms.');
  }
  if (flags.wait && !id) throw new UserError('`status --wait` requires a job id.');
  if (id) {
    const timeout = flags['timeout-ms'] === undefined ? DEFAULT_WAIT_TIMEOUT_MS : Number(flags['timeout-ms']);
    if (!Number.isFinite(timeout) || timeout < 0) throw new UserError('--timeout-ms must be a non-negative number.');
    const deadline = Date.now() + timeout;
    let timedOut = false;
    for (;;) {
      const rec = requireJob(root, id);
      const info = jobs.inspect(root, rec);
      if (!info) throw new UserError(`Job ${id} was cleaned up.`);
      if (!flags.wait || info.status !== 'running') return jobStatus(root, info, timedOut, flags.wait);
      const left = deadline - Date.now();
      if (left <= 0) {
        timedOut = true;
        return jobStatus(root, info, true, true);
      }
      await sleep(Math.min(300, left));
    }
  }
  jobs.retention(root); // only the list view prunes: asking for one job never deletes others
  const infos = sessionInfos(root, flags.workspace);
  const byEnd = (a, b) => (a.final.endedAt < b.final.endedAt ? 1 : a.final.endedAt > b.final.endedAt ? -1 : 0);
  const running = infos.filter((i) => i.status === 'running');
  const withProcesses = infos.filter((i) => i.final && i.hasProcess);
  const finished = infos.filter((i) => i.final && !i.hasProcess).sort(byEnd);
  const v = (i) => {
    const data = view(root, i);
    if (flags.workspace) data.threadId = i.job.threadId || null;
    return data;
  };
  const report = {
    running: running.map(v),
    withProcesses: withProcesses.map(v),
    latestFinished: finished[0] ? v(finished[0]) : null,
    recent: (flags.all ? finished.slice(1) : finished.slice(1, 1 + RECENT_JOBS)).map(v),
    invalid: store.listInvalidJobs(root), // untrusted entries: listed, never acted on
  };
  return { code: 0, data: report, text: renderStatusReport(report) };
}

function jobStatus(root, info, timedOut, waited) {
  const data = view(root, info);
  if (waited) data.timedOut = timedOut;
  return { code: 0, data, text: renderJobStatus(data, { timedOut }) };
}

async function cmdResult(flags, positionals) {
  const root = git.getRepoRoot(process.cwd());
  let info;
  if (positionals[0]) {
    const rec = requireJob(root, positionals[0]);
    info = jobs.inspect(root, rec);
    if (!info) throw new UserError(`Job ${positionals[0]} was cleaned up.`);
  } else {
    info = sessionInfos(root)
      .filter((i) => i.final)
      .sort((a, b) => (a.final.endedAt < b.final.endedAt ? 1 : -1))[0];
    if (!info) throw new UserError('No finished jobs found for this session in this workspace.');
  }
  if (info.status === 'running') {
    throw new UserError(`Job ${info.id} is still running. Try again later, or wait with \`status ${info.id} --wait\`.`, { id: info.id, status: 'running' });
  }
  const data = jobData(root, info);
  return { code: 0, data, text: data.text };
}

async function cmdCancel(flags, positionals) {
  const root = git.getRepoRoot(process.cwd());
  let rec;
  if (positionals.length) {
    rec = requireJob(root, positionals[0]);
  } else {
    const active = sessionInfos(root).filter(jobs.isActive);
    if (!active.length) throw new UserError('No running job to cancel.');
    if (active.length > 1) {
      throw new UserError(`Several jobs are active (${active.map((a) => a.id).join(', ')}). Give the job id to cancel.`, { candidates: active.map((a) => a.id) });
    }
    rec = active[0];
  }
  const res = await jobs.cancelJob(root, rec);
  if (!res.ok) throw new UserError(res.error, { id: rec.id, status: res.status });
  let text = res.hadFinal
    ? `Job ${rec.id} had already ended with state ${res.status ?? 'unknown'}; terminated its remaining processes.\n`
    : `Cancelled job ${rec.id}.\n`;
  if (res.cleaned) text += `The record of job ${rec.id} was cleaned up concurrently, so its state is no longer stored.\n`;
  return { code: 0, data: { id: rec.id, status: res.status, cancelled: !res.hadFinal, text }, text };
}

// --- dispatch --------------------------------------------------------------------

// `review` takes no text (any positional gets the custom-focus error), so it only has its own options.
const REVIEW_SPEC = { valueFlags: ['base', 'scope'], flagsFirst: true, allowed: ['json', 'background', 'wait', 'base', 'scope'], maxPositionals: Infinity };
// Free-text commands recognise only their own control flags; the first unknown --token starts the text.
const ADVERSARIAL_SPEC = { valueFlags: ['base', 'scope'], flagsFirst: true, knownFlags: ['json', 'background', 'wait'] };
const RESCUE_SPEC = {
  valueFlags: ['model', 'effort', 'resume-job'],
  flagsFirst: true,
  knownFlags: ['json', 'background', 'wait', 'write', 'resume', 'fresh'],
};
const COMMANDS = {
  setup: { spec: { allowed: ['json', 'install'], maxPositionals: 0 }, run: (f) => cmdSetup(f) },
  review: { spec: REVIEW_SPEC, run: (f, p) => cmdReview(f, p, false) },
  'review-estimate': { spec: { valueFlags: REVIEW_SPEC.valueFlags, allowed: ['json', 'base', 'scope'], maxPositionals: 0 }, run: cmdReviewEstimate },
  'adversarial-review': { spec: ADVERSARIAL_SPEC, run: (f, p) => cmdReview(f, p, true) },
  rescue: { spec: RESCUE_SPEC, run: cmdRescue },
  'resume-candidate': { spec: { allowed: ['json'], maxPositionals: 0 }, run: cmdResumeCandidate },
  status: { spec: { valueFlags: ['timeout-ms'], allowed: ['json', 'wait', 'timeout-ms', 'all', 'workspace'], maxPositionals: 1 }, run: cmdStatus },
  result: { spec: { allowed: ['json'], maxPositionals: 1 }, run: cmdResult },
  cancel: { spec: { allowed: ['json'], maxPositionals: 1 }, run: cmdCancel },
};

// --json is a control flag; for free-text commands it only counts before the text.
function wantsJson(argv, spec) {
  const known = spec.knownFlags && new Set([...spec.knownFlags, ...(spec.valueFlags || [])]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (spec.flagsFirst && a === '--') return false; // explicit end of options: the rest is text
    if (!a.startsWith('--')) {
      if (spec.flagsFirst) return false;
      continue;
    }
    // `--option=value` of one of this command's options is an error (parseArgs), not the start of text
    const eq = a.indexOf('=');
    if (spec.flagsFirst && eq > 2 && (spec.valueFlags || []).concat(spec.knownFlags || []).includes(a.slice(2, eq))) continue;
    if (spec.flagsFirst && known && !known.has(a.slice(2))) return false; // the free text starts here
    if (a === '--json') return true;
    // a value flag consumes the next token only when there is one and it is not itself a flag
    if ((spec.valueFlags || []).includes(a.slice(2)) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++;
  }
  return false;
}

// Commands without free text accept only their own options and at most `maxPositionals` non-empty
// arguments. Anything else is an error, and above all never reaches "no id given: pick the active job".
function checkArguments(spec, flags, positionals) {
  if (!spec.allowed) return;
  const unknown = Object.keys(flags).find((k) => !spec.allowed.includes(k));
  if (unknown !== undefined) throw new UserError(`Unknown option --${unknown}. This command accepts: ${spec.allowed.map((a) => `--${a}`).join(', ')}.`);
  if (positionals.length > spec.maxPositionals) throw new UserError(`Unexpected argument "${positionals[spec.maxPositionals]}".`);
  if (positionals.some((p) => p.trim() === '')) throw new UserError('Empty argument; give a job id or nothing.');
}

function emit(json, { code = 0, data, text }) {
  process.stdout.write(json ? `${JSON.stringify({ ...data, text: data?.text ?? text })}\n` : text ?? '');
  process.exitCode = code;
}

function emitError(json, err) {
  const message = err instanceof Error ? err.message : String(err);
  if (json) process.stdout.write(`${JSON.stringify({ ...(err.data || {}), error: message })}\n`);
  else process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
}

const USAGE = `Usage: node claude-companion.mjs <cmd> [--json] [args]

Commands:
  setup [--install]                   Check (and optionally install) the Claude Code CLI
  review                              Read-only review of the working tree or branch diff
  adversarial-review [focus text]     Read-only review that challenges the design
  review-estimate                     Estimate a review without starting Claude
  rescue                              Delegate a task to Claude (read-only unless --write)
  resume-candidate                    Show the rescue job that --resume would continue
  status [jobId] [--workspace]        List jobs, or show/wait for one
  result [jobId]                      Show the result of a finished job
  cancel [jobId]                      Stop a running job
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'worker') {
    const { flags } = parseArgs(rest, { valueFlags: ['root', 'job-id'] });
    process.exitCode = await runWorker(flags.root, flags['job-id']);
    return;
  }
  const command = COMMANDS[cmd];
  if (!command) {
    process.stderr.write(`${cmd ? `Unknown command: ${cmd}\n\n` : ''}${USAGE}`);
    process.exitCode = cmd ? 1 : 0;
    return;
  }
  const json = wantsJson(rest, command.spec);
  try {
    const { flags, positionals } = parseArgs(rest, command.spec);
    checkArguments(command.spec, flags, positionals);
    emit(json, await command.run(flags, positionals));
  } catch (err) {
    emitError(json, err);
  }
}

main();
