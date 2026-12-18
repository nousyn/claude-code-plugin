// Pure functions over Claude's stream-json events: result lookup, status mapping (design D4),
// and progress lines. Events are NOT assumed to end with the result event.

import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

function parseEvent(line) {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null; // truncated or non-JSON line
  }
}

export function parseEvents(text) {
  return String(text || '').split('\n').map(parseEvent).filter(Boolean);
}

function* fileChunks(fd, position = 0) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const length = fs.readSync(fd, buffer, 0, buffer.length, position);
    if (length === 0) return;
    yield buffer.subarray(0, length);
    position += length;
  }
}

export function* readEvents(fd) {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  for (const bytes of fileChunks(fd)) {
    const lines = (partial + decoder.write(bytes)).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      const event = parseEvent(line);
      if (event) yield event;
    }
  }
  const event = parseEvent(partial + decoder.end());
  if (event) yield event;
}

export function resultEvent(events) {
  for (let i = events.length - 1; i >= 0; i--) if (events[i] && events[i].type === 'result') return events[i];
  return null;
}

function readResultMatches(result, returned, actual, startLine) {
  const text = typeof result === 'string' ? result : result?.[0]?.text;
  if (text === returned) return true;
  if (typeof text !== 'string') return false;
  const numbered = text.split(/\r?\n/);
  return actual.every((line, i) => {
    const match = /^\s*(\d+)(?:→|\t)([\s\S]*)$/.exec(numbered[i]);
    return match && Number(match[1]) === startLine + i && match[2] === line;
  });
}

const LINE_STRIDE = 1024;

function indexReviewInput(fd) {
  const offsets = [0];
  let position = 0;
  let breaks = 0;
  let endsWithLF = false;
  for (const chunk of fileChunks(fd)) {
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
      if (++breaks % LINE_STRIDE === 0) offsets.push(position + i + 1);
    }
    position += chunk.length;
    endsWithLF = chunk.at(-1) === 10;
  }
  return { offsets, lineCount: breaks + Number(!endsWithLF), endsWithLF };
}

function materialMatches(fd, offsets, start, actual, returned) {
  // The expected text bounds how much of a claimed window can match, including CRLF separators.
  const bytes = Buffer.allocUnsafe(Buffer.byteLength(returned) + actual.length + 1);
  const checkpoint = Math.floor((start - 1) / LINE_STRIDE);
  const end = start + actual.length - 1;
  let line = 1 + checkpoint * LINE_STRIDE;
  let size = 0;
  function append(chunk, from, to) {
    if (size + to - from > bytes.length) return false;
    size += chunk.copy(bytes, size, from, to);
    return true;
  }
  scan: for (const chunk of fileChunks(fd, offsets[checkpoint])) {
    let from = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
      if (line >= start && !append(chunk, from, nl + 1)) return false;
      if (line++ === end) break scan;
      from = nl + 1;
    }
    if (line >= start && !append(chunk, from, chunk.length)) return false;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } catch {
    return false;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length === actual.length + 1 && lines.at(-1) === '') lines.pop();
  return lines.length === actual.length && lines.every((text, i) => text === actual[i]);
}

// Null means no trustworthy read evidence. Read only the recorded windows from disk and compare
// their actual contents rather than trusting requested offsets or a successful verdict.
export function unreadReviewLines(events, filePath, fd) {
  const readIds = new Set();
  const covered = [];
  let index;
  for (const event of events) {
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    if (event.type === 'assistant') {
      for (const block of content) {
        if (block?.type === 'tool_use' && block.name === 'Read' && block.input?.file_path === filePath) readIds.add(block.id);
      }
    }
    const read = event.type === 'user' && event.tool_use_result;
    if (read?.type !== 'text' || read.file?.filePath !== filePath) continue;
    const result = content.find((block) => block?.type === 'tool_result' && !block.is_error && readIds.has(block.tool_use_id));
    if (!result) continue;
    const { startLine, numLines, totalLines, content: returned } = read.file;
    if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(numLines) || numLines < 1 || typeof returned !== 'string') continue;
    const actual = returned.split(/\r?\n/);
    if (actual.length === numLines + 1 && actual.at(-1) === '') actual.pop();
    if (actual.length !== numLines || !readResultMatches(result.content, returned, actual, startLine)) continue;
    index ??= indexReviewInput(fd);
    const { offsets, lineCount, endsWithLF } = index;
    const end = startLine + numLines - 1;
    if ((totalLines !== lineCount && totalLines !== lineCount + Number(endsWithLF)) || end > totalLines) continue;
    if (materialMatches(fd, offsets, startLine, actual, returned)) covered.push([startLine, Math.min(end, lineCount)]);
  }
  if (!covered.length) return null;
  const gaps = [];
  const gap = (start, end) => start === end ? String(start) : `${start}-${end}`;
  let next = 1;
  for (const [start, end] of covered.sort((a, b) => a[0] - b[0])) {
    if (next < start) gaps.push(gap(next, start - 1));
    next = Math.max(next, end + 1);
  }
  if (next <= index.lineCount) gaps.push(gap(next, index.lineCount));
  return gaps;
}

// Real CLI (2.1.345), logged out: result has is_error:true, subtype:"success",
// api_error:"no_credential", and the preceding assistant event has error:"authentication_failed".
export function isAuthFailure(events, ev = resultEvent(events)) {
  if (!ev || ev.is_error !== true) return false;
  if (ev.api_error === 'no_credential' || ev.api_error_status === 401 || ev.api_error_status === 403) return true;
  return events.some((e) => e && e.type === 'assistant' && e.error === 'authentication_failed');
}

const AUTH_TEXT = /not logged in|\/login|authentication|unauthorized|invalid api key|oauth token|credential/i;
export const looksLikeAuthError = (text) => AUTH_TEXT.test(String(text || ''));

const isSuccess = (ev) => ev.is_error === false && ev.subtype === 'success';

// The CLI's own wording for an auth error result, anchored so that a task that merely discusses
// logins or credentials is not mistaken for one.
const CLI_AUTH_RESULT = /^\s*(not logged in|invalid api key)\b/i;

// The one place that decides "this result is an authentication failure": the structured markers, or an
// error result that starts with the CLI's own auth message. judge() and sessionEstablished() both use it.
// The broad looksLikeAuthError is only for stderr when no result event exists.
export function resultIsAuthFailure(events, ev = resultEvent(events)) {
  if (!ev) return false;
  return isAuthFailure(events, ev) || (!isSuccess(ev) && CLI_AUTH_RESULT.test(errorText(ev)));
}

export function tail(text, max = 1500) {
  const t = String(text || '').trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

function errorText(ev) {
  if (typeof ev.result === 'string' && ev.result.trim()) return ev.result.trim();
  if (Array.isArray(ev.errors) && ev.errors.length) return ev.errors.map(String).join('; ');
  return `Claude reported an error result (${ev.subtype || 'unknown'}${ev.terminal_reason ? `, ${ev.terminal_reason}` : ''}).`;
}

// Map what we know to a final state (without status timestamps).
//   exitCode: number | null | undefined  (undefined/null/signal = unknown)
export function judge({ events, exitCode, signal, stderr, spawnError }) {
  if (spawnError) return { status: 'failed', reason: `Failed to start: ${spawnError.message || spawnError}` };
  const ev = resultEvent(events);
  if (ev) {
    const sessionId = ev.session_id || null;
    if (ev.is_error === false && ev.subtype === 'success') {
      const out = { status: 'completed', result: typeof ev.result === 'string' ? ev.result : '', sessionId };
      if (ev.structured_output !== undefined && ev.structured_output !== null) out.structured = ev.structured_output;
      return out;
    }
    const reason = errorText(ev);
    const out = { status: 'failed', reason, sessionId };
    if (resultIsAuthFailure(events, ev)) out.auth = true;
    return out;
  }
  if (Number.isInteger(exitCode) && exitCode !== 0 && !signal) {
    const err = tail(stderr);
    const out = { status: 'failed', exitCode, reason: `claude exited with code ${exitCode}${err ? `: ${err}` : ''}` };
    if (looksLikeAuthError(stderr)) out.auth = true; // the whole stderr: the shown reason is only its tail
    return out;
  }
  const why = signal ? `killed by ${signal}` : Number.isInteger(exitCode) ? 'exit code 0' : 'exit code unknown';
  return { status: 'unknown', reason: `No result event was produced (${why}).` };
}

// A Claude session counts as established when a non-startup-error result event exists.
export function sessionEstablished(events) {
  const ev = resultEvent(events);
  return Boolean(ev && ev.session_id && !resultIsAuthFailure(events, ev));
}

const short = (s, n = 100) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const TOOL_PHASE = { Bash: 'running', Edit: 'editing', Write: 'editing', MultiEdit: 'editing', NotebookEdit: 'editing' };

function describeTool(block) {
  const i = block.input || {};
  switch (block.name) {
    case 'Bash':
      return `Running: ${short(i.command)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Editing: ${short(i.file_path || i.notebook_path)}`;
    case 'Write':
      return `Writing: ${short(i.file_path)}`;
    case 'Read':
      return `Reading: ${short(i.file_path)}`;
    case 'Grep':
    case 'Glob':
      return `Searching: ${short(i.pattern)}`;
    default:
      return `Using ${block.name}`;
  }
}

export function toolUses(events) {
  const out = [];
  for (const e of events) {
    if (!e || e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content) if (b && b.type === 'tool_use') out.push(b);
  }
  return out;
}

export function progressLines(events, max = 4) {
  return toolUses(events).map(describeTool).slice(-max);
}

export function phaseOf(events) {
  if (resultEvent(events)) return 'finalizing';
  const last = toolUses(events).at(-1);
  if (!last) return events.length ? 'starting' : 'queued';
  return TOOL_PHASE[last.name] || 'investigating';
}
