import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import * as store from '../runtime/lib/store.mjs';
import { makeSandbox, root as pluginRoot } from './helpers.mjs';

const PROJECT_GITIGNORE = 'node_modules/\ndist/\n';

// A project whose `.cc-plugin` is a symlink to the repository root itself: following it would let the
// plugin overwrite the project's own `.gitignore`.
function symlinkedState(sb) {
  sb.write('.gitignore', PROJECT_GITIGNORE);
  fs.symlinkSync(sb.repo, path.join(sb.repo, '.cc-plugin'));
  return () => assert.equal(fs.readFileSync(path.join(sb.repo, '.gitignore'), 'utf8'), PROJECT_GITIGNORE, 'the project .gitignore is untouched');
}

test('a .cc-plugin symlink is refused by rescue, status, result and cancel; nothing is written', () => {
  const sb = makeSandbox();
  try {
    const untouched = symlinkedState(sb);
    const before = fs.readdirSync(sb.repo).sort();
    for (const args of [['rescue', '--wait', '--json', 'do it'], ['status', '--json'], ['result', '--json'], ['cancel', 'task-abc', '--json']]) {
      const r = sb.run(args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.json().error, /symbolic link; refusing to use it/, args.join(' '));
      untouched();
    }
    assert.equal(sb.runs().length, 0, 'claude never ran');
    assert.deepEqual(fs.readdirSync(sb.repo).sort(), before, 'no file was created');
  } finally {
    fs.rmSync(path.join(sb.repo, '.cc-plugin'), { force: true }); // the link, not what it points to
    sb.cleanup();
  }
});

test('a symlinked .cc-plugin/jobs, trash or .gitignore is refused and its target is left alone', () => {
  const sb = makeSandbox();
  try {
    const outside = path.join(sb.tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'keep\n');
    for (const name of ['jobs', 'trash']) {
      fs.rmSync(sb.stateDir(), { recursive: true, force: true });
      fs.mkdirSync(sb.stateDir());
      fs.symlinkSync(outside, path.join(sb.stateDir(), name));
      const r = sb.run(['status', '--json']);
      assert.notEqual(r.status, 0, name);
      assert.match(r.json().error, /symbolic link/, name);
    }
    fs.rmSync(sb.stateDir(), { recursive: true, force: true });
    fs.mkdirSync(sb.stateDir());
    const target = path.join(outside, 'target-ignore');
    fs.writeFileSync(target, 'precious\n');
    fs.symlinkSync(target, path.join(sb.stateDir(), '.gitignore'));
    const r = sb.run(['rescue', '--wait', '--json', 'do it']);
    assert.notEqual(r.status, 0);
    assert.match(r.json().error, /symbolic link/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'precious\n');
    assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'keep\n');
    assert.deepEqual(fs.readdirSync(outside).sort(), ['target-ignore', 'victim.txt']);
    assert.equal(sb.runs().length, 0);
  } finally {
    sb.cleanup();
  }
});

test('material writing rechecks a state directory replaced after task creation', () => {
  const sb = makeSandbox();
  try {
    const id = 'task-capture';
    store.createJobDir(sb.repo, id);
    const outside = path.join(sb.tmp, 'moved-state');
    fs.renameSync(sb.stateDir(), outside);
    fs.symlinkSync(outside, sb.stateDir());
    assert.throws(() => store.writeFileOnce(sb.repo, id, 'review-input.txt', 'patch'), /symbolic link/);
    assert.equal(fs.existsSync(path.join(outside, 'jobs', id, 'review-input.txt')), false);
  } finally {
    fs.rmSync(sb.stateDir(), { force: true });
    sb.cleanup();
  }
});
