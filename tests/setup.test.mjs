import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { FAKE_CLAUDE, makeSandbox } from './helpers.mjs';

// A fake npm that records every call; `install` makes a fake `claude` appear next to it.
function addFakeNpm(sb) {
  const log = path.join(sb.tmp, 'npm-calls.log');
  const script = `#!/bin/sh
echo "$@" >> "${log}"
if [ "$1" = install ]; then /bin/ln -sf "${FAKE_CLAUDE}" "${sb.bin}/claude"; fi
exit 0
`;
  fs.writeFileSync(path.join(sb.bin, 'npm'), script, { mode: 0o755 });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
}

test('4.1 setup: ready, not logged in, not installed', () => {
  const sb = makeSandbox();
  try {
    const ready = sb.run(['setup', '--json']);
    assert.equal(ready.status, 0);
    const r = ready.json();
    assert.deepEqual([r.ready, r.claude.installed, r.auth.loggedIn], [true, true, true]);
    assert.match(r.claude.version, /2\.1\.345/);
    assert.equal(r.nextSteps.length, 0);
    assert.match(sb.run(['setup']).stdout, /Status: ready[\s\S]*claude: 2\.1\.345/);

    const loggedOut = sb.run(['setup', '--json'], { env: sb.env({ fake: { loggedIn: false } }) }).json();
    assert.deepEqual([loggedOut.ready, loggedOut.claude.installed, loggedOut.auth.loggedIn], [false, true, false]);
    assert.ok(loggedOut.nextSteps.some((s) => s.includes('claude auth login')));
    assert.equal(loggedOut.auth.sandboxSuspected, false);
    assert.match(sb.run(['setup'], { env: sb.env({ fake: { loggedIn: false } }) }).stdout, /auth: not logged in/);

    // inside the Codex sandbox a failed login check proves nothing: no "not logged in", ready stays false
    const boxed = sb.run(['setup', '--json'], { env: sb.env({ fake: { loggedIn: false }, CODEX_SANDBOX: 'seatbelt' }) });
    assert.equal(boxed.status, 0);
    const b = boxed.json();
    assert.equal(b.ready, false);
    assert.equal(b.auth.sandboxSuspected, true);
    assert.deepEqual(b.nextSteps, ["The Codex sandbox may be hiding Claude's login state; rerun setup with escalated permissions."]);
    assert.match(b.text, /Codex sandbox may be hiding Claude's login state; rerun setup with escalated permissions/);
    assert.doesNotMatch(b.text, /not logged in|claude auth login/);
    // a successful check inside the sandbox is just ready
    assert.equal(sb.run(['setup', '--json'], { env: sb.env({ CODEX_SANDBOX: 'seatbelt' }) }).json().ready, true);

  } finally {
    sb.cleanup();
  }
  const bare = makeSandbox({ withClaude: false });
  try {
    const missing = bare.run(['setup', '--json'], { env: bare.bareEnv() }).json();
    assert.deepEqual([missing.ready, missing.claude.installed, missing.auth.loggedIn, missing.npm.available], [false, false, false, false]);
    assert.ok(missing.nextSteps.some((s) => /docs\.anthropic\.com/.test(s)));
  } finally {
    bare.cleanup();
  }
});

test('4.1 an old CLI without `auth status` JSON falls back to the exit status', () => {
  const sb = makeSandbox();
  try {
    // fake-claude prints JSON; emulate an old CLI by making the JSON unparseable via a wrapper
    const wrapper = path.join(sb.bin, 'claude');
    fs.rmSync(wrapper);
    fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = --version ]; then echo "1.0.0 (Claude Code)"; exit 0; fi\nif [ "$1" = auth ]; then echo "Logged in as someone"; exit 0; fi\nexit 1\n`, { mode: 0o755 });
    assert.equal(sb.run(['setup', '--json']).json().auth.loggedIn, true);
  } finally {
    sb.cleanup();
  }
});

test('4.1 --install: npm is called once with the install args and the check is repeated', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    const calls = addFakeNpm(sb);
    const plain = sb.run(['setup', '--json'], { env: sb.bareEnv() }).json();
    assert.deepEqual([plain.claude.installed, plain.npm.available], [false, true]);
    assert.ok(plain.nextSteps.some((s) => s.includes('setup --install')));
    assert.equal(calls().length, 0, 'plain setup never runs npm');

    const installed = sb.run(['setup', '--json', '--install'], { env: sb.bareEnv() });
    assert.equal(installed.status, 0, installed.stderr);
    assert.deepEqual(calls(), ['install -g @anthropic-ai/claude-code']);
    const r = installed.json();
    assert.equal(r.claude.installed, true, 'the check is repeated after installing');
    assert.equal(r.auth.loggedIn, true);
    assert.equal(r.ready, true);
    assert.match(r.actionsTaken[0], /npm install -g @anthropic-ai\/claude-code/);
  } finally {
    sb.cleanup();
  }
});

test('4.1 --install without npm fails and runs nothing', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    for (const name of ['npm', 'claude']) {
      const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env: sb.bareEnv(), encoding: 'utf8' });
      assert.notEqual(found.status, 0, `${name} must not resolve under bareEnv: ${found.stdout}`);
    }
    const r = sb.run(['setup', '--json', '--install'], { env: sb.bareEnv() });
    assert.notEqual(r.status, 0);
    assert.equal(r.stderr, '');
    assert.match(r.json().error, /npm is not available/);
    assert.equal(sb.calls().length, 0);
  } finally {
    sb.cleanup();
  }
});

test('4.2 review, adversarial-review and rescue refuse to start without claude and create no job', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    sb.write('change.txt', 'x\n');
    const env = sb.bareEnv();
    for (const args of [['review', '--wait'], ['adversarial-review', '--wait', 'focus'], ['rescue', '--wait', 'do something']]) {
      const [cmd, ...rest] = args;
      const r = sb.run([cmd, '--json', ...rest], { env });
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.json().error, /setup/, args.join(' '));
      assert.deepEqual(sb.jobIds(), []);
    }
    const plain = sb.run(['review'], { env });
    assert.notEqual(plain.status, 0);
    assert.match(plain.stderr, /setup/);
    assert.equal(fs.existsSync(sb.stateDir()), false, 'not even the state directory is created');
  } finally {
    sb.cleanup();
  }
});

test('4.1 an unsupported Node version makes setup not ready, with a next step', () => {
  const sb = makeSandbox();
  try {
    const r = sb.run(['setup', '--json'], { env: sb.env({ CC_PLUGIN_TEST_NODE_VERSION: '18.17.0' }) }).json();
    assert.equal(r.node.ok, false);
    assert.equal(r.claude.installed, true);
    assert.equal(r.auth.loggedIn, true);
    assert.equal(r.ready, false);
    assert.ok(r.nextSteps.some((s) => /Node\.js 18\.18/.test(s)));
    assert.equal(sb.run(['setup', '--json'], { env: sb.env({ CC_PLUGIN_TEST_NODE_VERSION: '18.18.0' }) }).json().ready, true);
  } finally {
    sb.cleanup();
  }
});

test('F173 a failing npm install exits non-zero with installError and keeps the re-check report', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    fs.writeFileSync(path.join(sb.bin, 'npm'), '#!/bin/sh\necho "EACCES: permission denied" >&2\nexit 1\n', { mode: 0o755 });
    const r = sb.run(['setup', '--json', '--install'], { env: sb.bareEnv() });
    assert.notEqual(r.status, 0);
    const out = r.json();
    assert.match(out.installError, /EACCES/);
    assert.equal(out.claude.installed, false, 'the report is still there');
    assert.equal(out.ready, false);
    assert.match(out.actionsTaken[0], /exit 1/);
    assert.match(out.text ?? r.stdout, /npm install failed/);
    // plain setup that is simply not ready stays at exit 0
    const plain = sb.run(['setup', '--json'], { env: sb.bareEnv() });
    assert.equal(plain.status, 0);
    assert.equal(plain.json().installError, undefined);
  } finally {
    sb.cleanup();
  }
});

test('npm failing with whitespace-only stderr is still a failed install, with a non-empty installError', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    fs.writeFileSync(path.join(sb.bin, 'npm'), '#!/bin/sh\necho "   " >&2\nexit 1\n', { mode: 0o755 });
    const r = sb.run(['setup', '--json', '--install'], { env: sb.bareEnv() });
    assert.notEqual(r.status, 0);
    assert.match(r.json().installError, /npm exited with code 1/);
  } finally {
    sb.cleanup();
  }
});
