// Text rendering: setup report, review results, job views, status tables.
import fs from 'node:fs';

// --- review output ----------------------------------------------------------

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];
const severityRank = (s) => {
  const i = SEVERITY_ORDER.indexOf(s);
  return i === -1 ? SEVERITY_ORDER.length : i;
};

// A hand-written checker for the subset of JSON Schema the review schema uses (type, enum, required,
// properties, additionalProperties: false, items, minLength, minimum, maximum). The schema file is the
// single source of the constraints. Returns the first problem as text, or null.
const SCHEMA = JSON.parse(fs.readFileSync(new URL('../schemas/review-output.schema.json', import.meta.url), 'utf8'));
const typeOk = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  integer: Number.isInteger,
  number: (v) => typeof v === 'number' && Number.isFinite(v),
};

function check(schema, value, where) {
  if (schema.type && !typeOk[schema.type](value)) return `\`${where}\` must be ${schema.type === 'object' ? 'an object' : `a ${schema.type}`}.`;
  if (schema.enum && !schema.enum.includes(value)) return `\`${where}\` must be one of ${schema.enum.join(', ')}.`;
  if (schema.minLength !== undefined && value.trim().length < schema.minLength) return `\`${where}\` must not be empty.`;
  if (schema.minimum !== undefined && value < schema.minimum) return `\`${where}\` must be at least ${schema.minimum}.`;
  if (schema.maximum !== undefined && value > schema.maximum) return `\`${where}\` must be at most ${schema.maximum}.`;
  if (schema.type === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `\`${where}\` is missing \`${key}\`.`;
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      const err = Object.hasOwn(value, key) ? check(sub, value[key], where === 'review' ? key : `${where}.${key}`) : null;
      if (err) return err;
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(value).find((k) => !Object.hasOwn(schema.properties ?? {}, k));
      if (extra !== undefined) return `\`${where}\` has the unexpected property \`${extra}\`.`;
    }
  }
  if (schema.type === 'array' && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const err = check(schema.items, value[i], `${where}[${i}]`);
      if (err) return err;
    }
  }
  return null;
}

export function validateReview(data) {
  const err = check(SCHEMA, data, 'review');
  if (err) return err;
  const bad = data.findings.findIndex((f) => f.line_end < f.line_start);
  return bad === -1 ? null : `\`findings[${bad}].line_end\` must not be smaller than \`line_start\`.`;
}

// Fallback when Claude put the JSON in its answer text instead of structured_output.
export function parseReviewJson(text) {
  const candidates = [...String(text).matchAll(/```json\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  candidates.push(String(text));
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(candidates[i].trim());
      if (!validateReview(obj)) return obj;
    } catch {
      // not JSON: try the next candidate
    }
  }
  return null;
}

const lineRange = (f) => (f.line_end === f.line_start ? `:${f.line_start}` : `:${f.line_start}-${f.line_end}`);

export function renderReview(review, { targetLabel } = {}) {
  const lines = ['# Claude adversarial review', ''];
  if (targetLabel) lines.push(`Target: ${targetLabel}`);
  lines.push(`Verdict: ${review.verdict}`, '', review.summary, '');
  const findings = [...review.findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  if (!findings.length) {
    lines.push('No material findings.');
  } else {
    lines.push('Findings:');
    for (const f of findings) {
      lines.push(`- [${f.severity}] ${f.title} (${f.file}${lineRange(f)})`);
      lines.push(`  ${f.body}`);
      if (f.recommendation) lines.push(`  Recommendation: ${f.recommendation}`);
    }
  }
  if (review.next_steps.length) lines.push('', 'Next steps:', ...review.next_steps.map((s) => `- ${s}`));
  return lines.join('\n');
}

// --- job views --------------------------------------------------------------

export function formatDuration(startIso, endIso) {
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (Number.isNaN(ms) || ms < 0) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

function statusText(v) {
  if (v.status === 'running') return 'running';
  return v.hasProcess ? `${v.status} (processes still running)` : v.status;
}

export function renderTarget(target) {
  if (!target?.label) return '';
  if (target.headSha) return `Target: ${target.label} (merge-base ${target.mergeBase}, head ${target.headSha})`;
  if (target.captureEndedAt) {
    return `Target: ${target.label} (captured ${target.captureStartedAt} to ${target.captureEndedAt}; concurrent edits may combine content from different times)`;
  }
  return `Target: ${target.label}`;
}

function pushDetails(lines, v, { hints = false } = {}) {
  lines.push(`- ${v.id} | ${statusText(v)} | ${v.kind}${v.summary ? ` | ${v.summary}` : ''}`);
  if (Object.hasOwn(v, 'threadId')) lines.push(`  Thread: ${cell(v.threadId) || '(unmarked)'}`);
  if (v.target) lines.push(`  ${renderTarget(v.target)}`);
  if (v.phase) lines.push(`  Phase: ${v.phase}`);
  lines.push(`  ${v.status === 'running' ? 'Elapsed' : 'Duration'}: ${v.elapsed}`);
  if (v.reason && v.status !== 'completed') lines.push(`  Reason: ${v.reason}`);
  if (v.hasProcess) lines.push(`  Processes are still running. Stop them with: cancel ${v.id}`);
  if (hints) {
    if (v.status === 'running') lines.push(`  Cancel: cancel ${v.id}`);
    else lines.push(`  Result: result ${v.id}`);
  }
  if (v.progress?.length) {
    lines.push('  Progress:');
    for (const p of v.progress) lines.push(`    ${p}`);
  }
}

export function renderStatusReport(report) {
  const lines = ['# Claude Code Status', ''];
  if (report.running.length) {
    lines.push('Active jobs:', '| Job | Kind | Status | Phase | Elapsed | Summary | Actions |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const v of report.running) {
      lines.push(`| ${cell(v.id)} | ${cell(v.kind)} | ${cell(statusText(v))} | ${cell(v.phase)} | ${cell(v.elapsed)} | ${cell(v.summary)} | \`status ${v.id}\`<br>\`cancel ${v.id}\` |`);
    }
    lines.push('', 'Live details:');
    for (const v of report.running) pushDetails(lines, v);
    lines.push('');
  }
  if (report.withProcesses.length) {
    lines.push('Finished, but processes are still running:');
    for (const v of report.withProcesses) pushDetails(lines, v, { hints: true });
    lines.push('');
  }
  if (report.latestFinished) {
    lines.push('Latest finished:');
    pushDetails(lines, report.latestFinished, { hints: true });
    lines.push('');
  }
  if (report.recent.length) {
    lines.push('Recent jobs:');
    for (const v of report.recent) pushDetails(lines, v, { hints: true });
    lines.push('');
  } else if (!report.running.length && !report.withProcesses.length && !report.latestFinished) {
    lines.push('No jobs recorded yet.', '');
  }
  if (report.invalid?.length) {
    lines.push('Invalid job records (ignored; no actions are offered for them):');
    for (const r of report.invalid) lines.push(`- ${r.id} | invalid | ${r.reason}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function renderJobStatus(v, { timedOut } = {}) {
  const lines = ['# Claude Code Job Status', ''];
  pushDetails(lines, v, { hints: true });
  if (v.sessionId) lines.push(`  Claude session ID: ${v.sessionId}`);
  if (timedOut) lines.push('', 'Timed out while waiting; the job is still running.');
  return lines.join('\n').trimEnd() + '\n';
}

// The text `result` (and a finished foreground run) shows. `v.result` is the already-rendered body.
export function renderJobResult(v, { target = renderTarget(v.target) } = {}) {
  // A resumable session (a result event without an auth failure) is shown whatever the final state.
  const resume = v.sessionId ? `\nClaude session ID: ${v.sessionId}\nResume in Claude: ${v.resumeCommand}\n` : '';
  const leftover = v.hasProcess ? `\nProcesses are still running. Stop them with: cancel ${v.id}\n` : '';
  const prefix = v.status !== 'completed' && target ? `${target}\n\n` : '';
  return prefix + jobResultBody(v) + resume + leftover;
}

function jobResultBody(v) {
  switch (v.status) {
    case 'completed':
      return v.result.endsWith('\n') ? v.result : `${v.result}\n`;
    case 'failed': {
      const lines = [`Job ${v.id} failed.`, '', v.reason || 'No failure reason was recorded.'];
      if (v.auth) lines.push('', 'Claude is not signed in or authentication failed. Run the plugin `setup` skill and `claude auth login`.');
      return lines.join('\n') + '\n';
    }
    case 'cancelled':
      return `Job ${v.id} was cancelled.\n${v.reason ? `\n${v.reason}\n` : ''}`;
    default:
      return `The outcome of job ${v.id} could not be confirmed.\n${v.reason ?? ''}`.trimEnd() + '\n';
  }
}

// --- setup ------------------------------------------------------------------

export function renderSetupReport(r) {
  const lines = [
    '# Claude Code Setup',
    '',
    `Status: ${r.ready ? 'ready' : 'needs attention'}`,
    '',
    'Checks:',
    `- node: ${r.node.version}${r.node.ok ? '' : ' (Node >= 18.18 required)'}`,
    `- npm: ${r.npm.available ? r.npm.path : 'not available'}`,
    `- claude: ${r.claude.installed ? r.claude.version : 'not installed'}`,
    `- auth: ${r.auth.loggedIn ? `logged in${r.auth.method ? ` (${r.auth.method})` : ''}` : r.claude.installed ? (r.auth.sandboxSuspected ? 'could not be checked (the Codex sandbox may be hiding the login state)' : 'not logged in') : 'unknown (claude is not installed)'}`,
    '',
  ];
  if (r.actionsTaken.length) lines.push('Actions taken:', ...r.actionsTaken.map((a) => `- ${a}`), '');
  if (r.nextSteps.length) lines.push('Next steps:', ...r.nextSteps.map((s) => `- ${s}`), '');
  return lines.join('\n').trimEnd() + '\n';
}
