import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { makeSandbox, root } from './helpers.mjs';

// 9.3: every command shown in a fenced block of the README runs as written
// (from a checkout root; here against a sandbox project with the fake claude).
// Expected exit code per README command (the sandbox runs the commands in the README's order, so
// `result` finds the rescue just before it, and `cancel` finds nothing running).
const EXPECTED_EXIT = {
  setup: 0,
  review: 0,
  'adversarial-review': 0,
  rescue: 0,
  'resume-candidate': 0,
  status: 0,
  result: 0,
  cancel: 1,
};

test('9.3 README command blocks run verbatim', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const commands = [...readme.matchAll(/```bash\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1].split('\n'))
    .filter((l) => l.startsWith('node runtime/claude-companion.mjs'));
  assert.ok(commands.length >= 8, 'the README documents the companion commands');
  const sb = makeSandbox();
  try {
    sb.write('change.txt', 'x\n');
    // the checkout layout: runtime/ next to the working directory's parent
    fs.symlinkSync(path.join(root, 'runtime'), path.join(sb.repo, 'runtime'));
    sb.git(['add', '-A']); // runtime/ is a symlink inside the project: harmless
    for (const line of commands) {
      const r = spawnSync('sh', ['-c', line], { cwd: sb.repo, env: sb.env({ fake: {} }), encoding: 'utf8', timeout: 30000 });
      const sub = line.split(/\s+/)[2];
      assert.ok(sub in EXPECTED_EXIT, `${line}: no expected exit code defined`);
      assert.equal(r.status, EXPECTED_EXIT[sub], `${line}: exit ${r.status}\n${r.stdout}${r.stderr}`);
      assert.doesNotMatch(r.stdout + r.stderr, /Unknown command|Usage: node claude-companion|SyntaxError|\n\s+at /, line);
    }
  } finally {
    sb.cleanup();
  }
});
