import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatDuration,
  parseReviewJson,
  renderJobResult,
  renderReview,
  renderSetupReport,
  renderStatusReport,
  validateReview,
} from '../runtime/lib/render.mjs';

const review = {
  verdict: 'needs-attention',
  summary: 'Do not ship.',
  findings: [
    { severity: 'low', title: 'Nit', body: 'minor', file: 'a.js', line_start: 3, line_end: 3, confidence: 0.4, recommendation: '' },
    { severity: 'critical', title: 'Data loss', body: 'drops rows', file: 'b.js', line_start: 10, line_end: 12, confidence: 0.9, recommendation: 'Add a guard.' },
  ],
  next_steps: ['Fix b.js'],
};

test('renderReview sorts by severity and formats locations', () => {
  const text = renderReview(review, { targetLabel: 'working tree diff' });
  assert.match(text, /Target: working tree diff/);
  assert.match(text, /Verdict: needs-attention/);
  assert.ok(text.indexOf('[critical]') < text.indexOf('[low]'));
  assert.match(text, /\(b\.js:10-12\)/);
  assert.match(text, /\(a\.js:3\)/);
  assert.match(text, /Recommendation: Add a guard\./);
  assert.match(text, /Next steps:\n- Fix b\.js$/);
});

test('renderReview with no findings', () => {
  assert.match(renderReview({ ...review, findings: [] }), /No material findings\./);
});

test('validateReview follows the schema file: a valid sample passes, every kind of mismatch is named', () => {
  assert.equal(validateReview(review), null);
  const f0 = review.findings[0];
  const withFinding = (over) => ({ ...review, findings: [{ ...f0, ...over }] });
  const cases = [
    [null, /object/],
    [{ ...review, verdict: '' }, /verdict/],
    [{ ...review, verdict: 'pass' }, /verdict.*one of/],
    [{ ...review, summary: '  ' }, /summary/],
    [{ ...review, findings: 'x' }, /findings/],
    [{ ...review, findings: [null] }, /findings\[0\]/],
    [{ ...review, findings: [{}] }, /missing/],
    [{ ...review, next_steps: undefined }, /next_steps/],
    [{ ...review, next_steps: [12] }, /next_steps\[0\].*string/],
    [{ ...review, next_steps: ['ok', ' '] }, /next_steps\[1\].*empty/],
    [{ ...review, extra: 1 }, /unexpected property/],
    [withFinding({ severity: 'blocker' }), /severity.*one of/],
    [withFinding({ title: '' }), /title/],
    [withFinding({ file: undefined }), /\.file`/],
    [withFinding({ line_start: 0 }), /line_start.*at least 1/],
    [withFinding({ line_start: 1.5 }), /line_start.*integer/],
    [withFinding({ line_start: 9, line_end: 4 }), /line_end.*smaller/],
    [withFinding({ confidence: 1.5 }), /confidence.*at most 1/],
    [withFinding({ confidence: -0.1 }), /confidence.*at least 0/],
    [withFinding({ confidence: '0.5' }), /confidence.*number/],
    [withFinding({ recommendation: 3 }), /recommendation/],
    [withFinding({ surprise: true }), /unexpected property/],
    [{ verdict: 'approve', summary: 's', findings: [{}], next_steps: [12] }, /./],
  ];
  for (const [value, re] of cases) assert.match(String(validateReview(value)), re, JSON.stringify(value));
});

test('parseReviewJson prefers fenced blocks and rejects wrong shapes', () => {
  const fenced = `Here you go:\n\`\`\`json\n${JSON.stringify(review)}\n\`\`\`\n`;
  assert.equal(parseReviewJson(fenced).verdict, 'needs-attention');
  assert.equal(parseReviewJson(JSON.stringify(review)).summary, 'Do not ship.');
  assert.equal(parseReviewJson('{"verdict":"approve"}'), null);
  assert.equal(parseReviewJson('{"verdict":"pass","summary":"s","findings":[{}],"next_steps":[12]}'), null);
  assert.equal(parseReviewJson('plain prose'), null);
});

test('formatDuration', () => {
  assert.equal(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T00:00:42Z'), '42s');
  assert.equal(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T00:02:05Z'), '2m 5s');
  assert.equal(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T01:30:00Z'), '1h 30m');
  assert.equal(formatDuration('bad', 'worse'), '-');
});

test('renderJobResult per terminal state', () => {
  const base = { id: 'task-1', kind: 'rescue', hasProcess: false };
  const done = renderJobResult({ ...base, status: 'completed', result: 'all good', sessionId: 's-1', resumeCommand: 'claude --resume s-1' });
  assert.match(done, /^all good\n/);
  assert.match(done, /Resume in Claude: claude --resume s-1/);
  assert.doesNotMatch(renderJobResult({ ...base, status: 'completed', result: 'x' }), /claude --resume/);
  assert.match(renderJobResult({ ...base, status: 'failed', reason: 'boom', auth: true }), /boom[\s\S]*setup/);
  assert.doesNotMatch(renderJobResult({ ...base, status: 'failed', reason: 'boom' }), /setup/);
  assert.match(renderJobResult({ ...base, status: 'unknown', reason: 'no result' }), /could not be confirmed/);
  const cancelled = renderJobResult({ ...base, status: 'cancelled', hasProcess: true });
  assert.match(cancelled, /was cancelled\.\n[\s\S]*Processes are still running/);
  assert.equal(cancelled.split('Processes are still running').length - 1, 1, 'the leftover-process hint appears exactly once');
  assert.equal(renderJobResult({ ...base, status: 'completed', result: 'x', hasProcess: true }).split('Processes are still running').length - 1, 1);
});

test('renderStatusReport lists sections and flags leftover processes', () => {
  const v = (id, status, extra = {}) => ({ id, kind: 'rescue', status, hasProcess: false, elapsed: '5s', summary: 's', ...extra });
  const text = renderStatusReport({
    running: [v('a', 'running', { phase: 'running', progress: ['Running: npm test'] })],
    withProcesses: [v('b', 'cancelled', { hasProcess: true })],
    latestFinished: v('c', 'completed'),
    recent: [v('d', 'failed', { reason: 'boom' })],
  });
  assert.match(text, /Active jobs:/);
  assert.match(text, /Running: npm test/);
  assert.match(text, /b \| cancelled \(processes still running\)/);
  assert.match(text, /Latest finished:[\s\S]*c \| completed/);
  assert.match(renderStatusReport({ running: [], withProcesses: [], latestFinished: v('c', 'completed', { phase: 'done' }), recent: [] }), /Phase: done/);
  assert.match(text, /Recent jobs:[\s\S]*Reason: boom/);
  assert.match(renderStatusReport({ running: [], withProcesses: [], latestFinished: null, recent: [] }), /No jobs recorded yet\./);
});

test('renderSetupReport', () => {
  const report = {
    ready: false,
    node: { version: '26.0.0', ok: true },
    npm: { available: true, path: '/usr/local/bin/npm' },
    claude: { installed: true, version: '2.1.345 (Claude Code)' },
    auth: { loggedIn: false },
    actionsTaken: [],
    nextSteps: ['Run `claude auth login`.'],
  };
  const text = renderSetupReport(report);
  assert.match(text, /Status: needs attention/);
  assert.match(text, /auth: not logged in/);
  assert.match(text, /claude auth login/);
});

test('validateReview is not fooled by prototype names: an own `constructor` field is an unexpected property', () => {
  assert.match(String(validateReview({ ...review, ['constructor']: 1 })), /unexpected property/);
  const bad = JSON.parse(JSON.stringify(review));
  bad.findings[0].constructor = 'x';
  assert.match(String(validateReview(bad)), /unexpected property/);
  assert.equal(parseReviewJson(JSON.stringify(bad)), null);
  assert.equal(validateReview(JSON.parse('{"__proto__":{},"verdict":"approve","summary":"s","findings":[],"next_steps":[]}')) === null, false);
});
