// Pure functions over Claude's stream-json events: result lookup, status mapping (design D4),
// and progress lines. Events are NOT assumed to end with the result event.

export function parseEvents(text) {
  const events = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // truncated or non-JSON line: skip
    }
  }
  return events;
}

export function resultEvent(events) {
  for (let i = events.length - 1; i >= 0; i--) if (events[i] && events[i].type === 'result') return events[i];
  return null;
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
