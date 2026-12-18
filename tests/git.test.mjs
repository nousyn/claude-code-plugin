import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  TargetError,
  describeTarget,
  getRepoRoot,
  hasWorkingTreeChanges,
  isValidRef,
  resolveReviewTarget,
  targetHasChanges,
} from '../runtime/lib/git.mjs';
import { ensureState } from '../runtime/lib/store.mjs';

test('isValidRef accepts ordinary refs', () => {
  for (const ref of ['main', 'HEAD', 'v1.2.3', 'feature/foo-bar', 'user/name.branch']) {
    assert.equal(isValidRef(ref), true, ref);
  }
});

test('isValidRef rejects shell metacharacters and odd shapes', () => {
  for (const ref of ['', 'main; rm -rf /', '$(whoami)', '`id`', 'main && x', '-x', 'a b', "a'b"]) {
    assert.equal(isValidRef(ref), false, JSON.stringify(ref));
  }
});

function makeRepo({ commit = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-git-test-')));
  const run = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 't');
  run('config', 'commit.gpgsign', 'false');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    run('add', '.');
    run('commit', '-q', '-m', 'init');
  }
  return { dir, run, write: (f, t) => fs.writeFileSync(path.join(dir, f), t), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('state directory ignores itself: invisible to git status', () => {
  const r = makeRepo();
  try {
    ensureState(r.dir);
    fs.writeFileSync(path.join(r.dir, '.cc-plugin', 'jobs', 'x.json'), '{}');
    assert.equal(hasWorkingTreeChanges(r.dir), false);
    assert.equal(r.run('status', '--porcelain', '--untracked-files=all'), '');
    r.write('real.txt', 'x');
    assert.equal(hasWorkingTreeChanges(r.dir), true);
  } finally {
    r.done();
  }
});

test('resolveReviewTarget: scope selection and --base precedence', () => {
  const r = makeRepo();
  try {
    r.run('checkout', '-q', '-b', 'feature');
    r.write('b.txt', 'b\n');
    r.run('add', '.');
    r.run('commit', '-q', '-m', 'b');
    // clean tree: auto -> branch against main
    let t = resolveReviewTarget(r.dir, {});
    assert.equal(t.mode, 'branch');
    assert.equal(t.baseRef, 'main');
    assert.equal(t.explicit, false);
    assert.equal(targetHasChanges(r.dir, t), true);
    assert.ok(describeTarget(t).includes(`git diff ${t.mergeBase} HEAD`));
    assert.ok(describeTarget(t).includes(`git log ${t.mergeBase}..HEAD`));
    // untracked file: auto -> working tree
    r.write('u.txt', 'u');
    t = resolveReviewTarget(r.dir, {});
    assert.equal(t.mode, 'working-tree');
    assert.equal(t.label, 'working tree diff');
    // --scope branch / --base override the dirty tree; --base wins over --scope
    assert.equal(resolveReviewTarget(r.dir, { scope: 'branch' }).baseRef, 'main');
    t = resolveReviewTarget(r.dir, { base: 'main', scope: 'working-tree' });
    assert.deepEqual([t.mode, t.baseRef, t.explicit], ['branch', 'main', true]);
    assert.throws(() => resolveReviewTarget(r.dir, { scope: 'nope' }), (e) => e instanceof TargetError && /auto, working-tree, branch/.test(e.message));
  } finally {
    r.done();
  }
});

test('resolveReviewTarget: empty targets are detected, not confused with errors', () => {
  const r = makeRepo();
  try {
    const t = resolveReviewTarget(r.dir, { base: 'main' });
    assert.equal(targetHasChanges(r.dir, t), false);
    assert.equal(targetHasChanges(r.dir, resolveReviewTarget(r.dir, { scope: 'working-tree' })), false);
  } finally {
    r.done();
  }
});

test('resolveReviewTarget: unusable branch targets report their cause', () => {
  const r = makeRepo();
  try {
    assert.throws(() => resolveReviewTarget(r.dir, { base: 'no-such-branch' }), /does not exist/);
    assert.throws(() => resolveReviewTarget(r.dir, { base: 'bad ref' }), /Invalid base ref/);
    r.run('checkout', '-q', '--orphan', 'island');
    r.write('i.txt', 'i');
    r.run('add', '.');
    r.run('commit', '-q', '-m', 'island');
    assert.throws(() => resolveReviewTarget(r.dir, { base: 'main' }), /no common ancestor/);
  } finally {
    r.done();
  }
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-nogit-')));
  try {
    assert.throws(() => resolveReviewTarget(outside, {}), /inside a Git repository/);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveReviewTarget: repository without commits', () => {
  const r = makeRepo({ commit: false });
  try {
    assert.throws(() => resolveReviewTarget(r.dir, {}), /no commits yet/);
    assert.throws(() => resolveReviewTarget(r.dir, { scope: 'branch' }), TargetError);
    r.write('staged.txt', 's');
    r.run('add', 'staged.txt');
    assert.equal(resolveReviewTarget(r.dir, {}).mode, 'working-tree');
    assert.equal(resolveReviewTarget(r.dir, { scope: 'working-tree' }).mode, 'working-tree');
    r.run('rm', '-q', '--cached', 'staged.txt'); // now untracked only
    assert.equal(resolveReviewTarget(r.dir, {}).mode, 'working-tree');
    assert.equal(targetHasChanges(r.dir, resolveReviewTarget(r.dir, {})), true);
  } finally {
    r.done();
  }
});

test('a failing git is an error, never an empty target', () => {
  const r = makeRepo();
  try {
    fs.writeFileSync(path.join(r.dir, '.git', 'index'), 'garbage');
    assert.throws(() => hasWorkingTreeChanges(r.dir), (e) => e instanceof TargetError && /git status failed/.test(e.message));
    assert.throws(() => resolveReviewTarget(r.dir, {}), TargetError);
    assert.throws(() => targetHasChanges(r.dir, { mode: 'branch', mergeBase: 'not-a-commit' }), /git diff failed/);
  } finally {
    r.done();
  }
});

test('origin/HEAD naming a branch that does not exist locally resolves to origin/<name>', () => {
  const r = makeRepo();
  try {
    const init = r.run('rev-parse', 'HEAD');
    r.run('update-ref', 'refs/remotes/origin/develop', init);
    r.run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    r.run('checkout', '-q', '-b', 'feature');
    r.run('branch', '-q', '-m', 'main', 'renamed'); // no local `develop`, and no `main` either
    r.write('b.txt', 'b\n');
    r.run('add', '.');
    r.run('commit', '-q', '-m', 'b');
    const t = resolveReviewTarget(r.dir, {});
    assert.equal(t.baseRef, 'origin/develop');
    assert.equal(t.mergeBase, init);
    assert.equal(targetHasChanges(r.dir, t), true);
    // with the local branch present the bare name is used
    r.run('branch', 'develop', init);
    assert.equal(resolveReviewTarget(r.dir, {}).baseRef, 'develop');
  } finally {
    r.done();
  }
});

test('a huge untracked file list (status output over 1 MiB) does not break target resolution', () => {
  const r = makeRepo();
  try {
    const pad = 'x'.repeat(100);
    for (let i = 0; i < 11000; i++) r.write(`f${String(i).padStart(5, '0')}-${pad}`, '');
    const t = resolveReviewTarget(r.dir, {});
    assert.equal(t.mode, 'working-tree');
    assert.equal(hasWorkingTreeChanges(r.dir), true);
    assert.equal(targetHasChanges(r.dir, t), true);
  } finally {
    r.done();
  }
});

test('an empty --base is an invalid base, not "no base"', () => {
  const r = makeRepo();
  try {
    assert.throws(() => resolveReviewTarget(r.dir, { base: '' }), (e) => e instanceof TargetError && /Invalid base ref/.test(e.message));
    assert.equal(resolveReviewTarget(r.dir, { base: null, scope: 'working-tree' }).mode, 'working-tree');
  } finally {
    r.done();
  }
});

test('getRepoRoot keeps trailing spaces in the directory name', () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-space-')));
  const dir = path.join(parent, 'repo ');
  fs.mkdirSync(dir);
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
    assert.equal(getRepoRoot(dir), dir);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('F188 a tag named like the default branch does not hijack the base: the branch is used, the label stays', () => {
  const r = makeRepo();
  try {
    const mainTip = r.run('rev-parse', 'HEAD');
    r.run('checkout', '-q', '-b', 'feature');
    r.write('b.txt', 'b\n');
    r.run('add', '.');
    r.run('commit', '-q', '-m', 'b');
    r.run('tag', 'main', 'HEAD'); // a tag `main` on a different commit than the branch `main`
    const target = resolveReviewTarget(r.dir, { scope: 'branch' });
    assert.equal(target.label, 'branch diff against main');
    assert.equal(target.mergeBase, mainTip);
    const auto = resolveReviewTarget(r.dir, {});
    assert.equal(auto.mergeBase, mainTip);
    // an explicit --base is the user's own ref and is taken as written
    assert.equal(resolveReviewTarget(r.dir, { base: 'main' }).mergeBase, r.run('rev-parse', 'HEAD'));
  } finally {
    r.done();
  }
});
