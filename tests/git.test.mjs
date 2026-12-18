import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  TargetError,
  captureReviewInput,
  describeTarget,
  estimateReview,
  getRepoRoot,
  hasWorkingTreeChanges,
  isValidRef,
  resolveReviewTarget,
  reviewInput,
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

async function captureText(input) {
  const file = path.join(input.root, '.git', 'capture-test.txt');
  const fd = fs.openSync(file, 'ax');
  try {
    await captureReviewInput(input, fd);
    return fs.readFileSync(file, 'utf8');
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(file);
  }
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
    assert.ok(describeTarget(t).includes(`merge-base ${t.mergeBase}`));
    assert.ok(describeTarget(t).includes(`commit ${t.headSha}`));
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
    const headSha = r.run('rev-parse', 'HEAD');
    assert.throws(() => targetHasChanges(r.dir, { mode: 'branch', mergeBase: 'not-a-commit', headSha }), (e) => e instanceof TargetError && /git diff failed/.test(e.message));
    fs.writeFileSync(path.join(r.dir, '.git', 'index'), 'garbage');
    assert.throws(() => hasWorkingTreeChanges(r.dir), (e) => e instanceof TargetError && /git status failed/.test(e.message));
    assert.throws(() => resolveReviewTarget(r.dir, {}), TargetError);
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


test('review estimate counts each path once and both layers toward the wait threshold', () => {
  const r = makeRepo();
  try {
    r.write('a.txt', 'a\n' + 'staged\n'.repeat(99));
    r.run('add', 'a.txt');
    r.write('a.txt', 'a\n' + 'staged\n'.repeat(99) + 'unstaged\n'.repeat(100));
    r.write('new\tfile\n', 'one');
    const atLimit = estimateReview(r.dir);
    assert.equal(atLimit.target.mode, 'working-tree');
    assert.deepEqual(atLimit.size, { paths: 2, added: 200, deleted: 0, binary: false });
    assert.equal(atLimit.recommendedMode, 'wait');
    r.write('new\tfile\n', 'one\ntwo\n');
    assert.equal(estimateReview(r.dir).recommendedMode, 'background');
    r.write('new\tfile\n', 'one');
    r.write('empty', '');
    const three = estimateReview(r.dir);
    assert.deepEqual(three.size, { paths: 3, added: 200, deleted: 0, binary: false });
    assert.equal(three.recommendedMode, 'background');
  } finally {
    r.done();
  }
});

test('review estimate counts a large untracked file before the first commit and flags binary size', () => {
  const r = makeRepo({ commit: false });
  try {
    assert.equal(estimateReview(r.dir, { scope: 'working-tree' }).empty, true);
    r.write('large', 'a\n'.repeat(201));
    const large = estimateReview(r.dir);
    assert.equal(large.empty, false);
    assert.deepEqual(large.size, { paths: 1, added: 201, deleted: 0, binary: false });
    assert.equal(large.recommendedMode, 'background');
    r.write('large', Buffer.from([0, 1]));
    assert.deepEqual(estimateReview(r.dir).size, { paths: 1, added: null, deleted: null, binary: true });
    assert.equal(estimateReview(r.dir).recommendedMode, 'background');
  } finally {
    r.done();
  }
});


test('fixed branch material stays between the resolved commits after ref movement', async () => {
  const r = makeRepo();
  try {
    const base = r.run('rev-parse', 'HEAD');
    r.run('checkout', '-qb', 'feature');
    r.write('first', 'FIRST\n');
    r.run('add', 'first');
    r.run('commit', '-qm', 'first');
    const head = r.run('rev-parse', 'HEAD');
    const input = reviewInput(r.dir, { base: 'main' });
    r.write('second', 'LATE\n');
    r.run('add', 'second');
    r.run('commit', '-qm', 'second');
    r.run('branch', '-f', 'main', 'HEAD');
    assert.equal(input.target.mergeBase, base);
    assert.equal(input.target.headSha, head);
    const material = await captureText(input);
    assert.match(material, /\+FIRST/);
    assert.doesNotMatch(material, /LATE|second/);
  } finally {
    r.done();
  }
});

test('workspace material captures each layer, records special paths and never reads a link target', async () => {
  const r = makeRepo({ commit: false });
  const outside = path.join(path.dirname(r.dir), path.basename(r.dir) + '-outside');
  try {
    fs.writeFileSync(outside, 'PRIVATE OUTSIDE CONTENT');
    r.write('staged', 'INDEX\n');
    r.run('add', 'staged');
    r.write('staged', 'WORKTREE\n');
    r.write('empty', '');
    r.write('binary', Buffer.from([0, 1, 2]));
    r.write(' spaced\tname\n', 'ODD NAME\n');
    fs.symlinkSync(outside, path.join(r.dir, 'external'));
    const material = await captureText(reviewInput(r.dir, {}));
    assert.match(material, /Staged changes[\s\S]*\+INDEX[\s\S]*Unstaged changes[\s\S]*-INDEX[\s\S]*\+WORKTREE/);
    assert.ok(material.includes(JSON.stringify(' spaced\tname\n')));
    assert.match(material, /"empty" \(empty file\)/);
    assert.match(material, /"binary" \(binary file; unavailable for line review\)/);
    assert.ok(material.includes(JSON.stringify(outside)));
    assert.doesNotMatch(material, /PRIVATE OUTSIDE CONTENT/);
  } finally {
    fs.rmSync(outside, { force: true });
    r.done();
  }
});

test('untracked material distinguishes the same text with and without a closing LF', async () => {
  const r = makeRepo();
  try {
    r.write('note', 'test');
    const withoutLF = await captureText(reviewInput(r.dir));
    r.write('note', 'test\n');
    const withLF = await captureText(reviewInput(r.dir));

    assert.notEqual(withoutLF, withLF);
    assert.match(withoutLF, /### "note"\ntest\n\\ No LF at end of file\n$/);
    assert.match(withLF, /### "note"\ntest\n$/);
  } finally {
    r.done();
  }
});

test('workspace capture can span edits, but aborts if a listed entry cannot be read', async () => {
  const r = makeRepo();
  const read = fs.readSync;
  try {
    r.write('first', 'OLD FIRST');
    r.write('second', 'OLD SECOND');
    const input = reviewInput(r.dir, {});
    const first = fs.statSync(path.join(r.dir, 'first'));
    fs.readSync = function (fd, ...args) {
      const contents = read.call(this, fd, ...args);
      const opened = fs.fstatSync(fd);
      if (contents > 0 && opened.dev === first.dev && opened.ino === first.ino) {
        r.write('first', 'NEW FIRST');
        r.write('second', 'NEW SECOND');
      }
      return contents;
    };
    const material = await captureText(input);
    assert.match(material, /OLD FIRST[\s\S]*NEW SECOND/);
    assert.doesNotMatch(material, /NEW FIRST|OLD SECOND/);
    fs.readSync = read;
    fs.unlinkSync(path.join(r.dir, 'second'));
    await assert.rejects(() => captureText(input), /Cannot capture untracked path "second"/);
  } finally {
    fs.readSync = read;
    r.done();
  }
});


test('workspace capture rejects invalid UTF-8 symbolic link values', async () => {
  const r = makeRepo();
  try {
    fs.symlinkSync(Buffer.from([0xe9]), path.join(r.dir, 'raw-link'));
    await assert.rejects(() => captureText(reviewInput(r.dir)), /symbolic link.*UTF-8/i);
    assert.equal(estimateReview(r.dir).size, null);
  } finally {
    r.done();
  }
});

test('Git patch decoding rejects invalid UTF-8 across layers and retains Unicode and binary markers', async () => {
  const r = makeRepo();
  try {
    r.write('a.txt', Buffer.from([0xe9, 0x0a]));
    await assert.rejects(() => captureText(reviewInput(r.dir)), /git diff.*UTF-8/i, 'unstaged');
    r.run('add', 'a.txt');
    await assert.rejects(() => captureText(reviewInput(r.dir)), /git diff.*UTF-8/i, 'staged');
    r.run('checkout', '-qb', 'feature');
    r.run('commit', '-qm', 'raw text');
    await assert.rejects(() => captureText(reviewInput(r.dir, { base: 'main' })), /git diff.*UTF-8/i, 'branch');

    r.write('a.txt', 'café \uFFFD\n');
    r.run('add', 'a.txt');
    r.run('commit', '-qm', 'Unicode text');
    assert.match(await captureText(reviewInput(r.dir, { base: 'main' })), /\+café \uFFFD/);
    r.write('a.txt', Buffer.from([0, 0xe9, 0x0a]));
    assert.match(await captureText(reviewInput(r.dir)), /Binary files .* differ/);
  } finally {
    r.done();
  }
});

test('review estimate counts UTF-8 split across bounded reads, and stops early on binary input', () => {
  const r = makeRepo();
  const originalRead = fs.readSync;
  const originalReadFile = fs.readFileSync;
  try {
    const lineCount = 2_000_002;
    const file = path.join(r.dir, 'large');
    const text = 'x'.repeat(64 * 1024 - 1) + 'é\n' + 'a\n'.repeat(lineCount - 2) + 'tail';
    r.write('large', text);
    r.write('empty', '');
    let total = 0;
    let max = 0;
    fs.readFileSync = (...args) => {
      assert.fail(`estimate read a whole file: ${args[0]}`);
    };
    fs.readSync = (fd, buffer, offset, length, position) => {
      const bytes = originalRead(fd, buffer, offset, length, position);
      total += bytes;
      max = Math.max(max, length);
      return bytes;
    };
    const result = estimateReview(r.dir);
    assert.deepEqual(result.size, { paths: 2, added: lineCount, deleted: 0, binary: false });
    assert.equal(result.recommendedMode, 'background');
    assert.equal(total, Buffer.byteLength(text));
    assert.ok(max > 0 && max <= 64 * 1024, `observed read size: ${max}`);

    fs.writeFileSync(file, Buffer.concat([Buffer.from([0]), Buffer.alloc(200_000)]));
    total = 0;
    max = 0;
    assert.deepEqual(estimateReview(r.dir).size, { paths: 2, added: null, deleted: null, binary: true });
    assert.ok(total > 0 && total <= 64 * 1024, `binary file consumed ${total} bytes`);
  } finally {
    fs.readSync = originalRead;
    fs.readFileSync = originalReadFile;
    r.done();
  }
});

test('untracked capture and estimation reject a parent replaced just before open', async () => {
  const r = makeRepo();
  const outside = fs.mkdtempSync(path.join(path.dirname(r.dir), 'cc-outside-'));
  const parent = path.join(r.dir, 'nested');
  const moved = path.join(r.dir, 'previous');
  const leafParent = path.join(parent, 'deeper');
  const target = path.join(leafParent, 'file');
  const secret = 'OUTSIDE SENTINEL';
  const open = fs.openSync;
  const read = fs.readFileSync;
  const readChunk = fs.readSync;
  try {
    fs.mkdirSync(leafParent, { recursive: true });
    fs.mkdirSync(path.join(outside, 'deeper'));
    fs.writeFileSync(target, 'inside\n');
    fs.writeFileSync(path.join(outside, 'deeper', 'file'), secret);
    const external = fs.statSync(path.join(outside, 'deeper', 'file'));
    const input = reviewInput(r.dir);
    for (const action of ['capture', 'estimate']) {
      let swapped = false;
      let readOutside = false;
      fs.openSync = (file, ...args) => {
        if (!swapped && (file === leafParent || file === target)) {
          fs.renameSync(parent, moved);
          fs.symlinkSync(outside, parent);
          swapped = true;
        }
        return open(file, ...args);
      };
      fs.readFileSync = (...args) => {
        const result = read(...args);
        readOutside ||= String(result).includes(secret);
        return result;
      };
      fs.readSync = (fd, ...args) => {
        const st = fs.fstatSync(fd);
        readOutside ||= st.dev === external.dev && st.ino === external.ino;
        return readChunk(fd, ...args);
      };
      try {
        if (action === 'capture') {
          await assert.rejects(() => captureText(input), /Cannot capture untracked path "nested\/deeper\/file"/);
        } else {
          const estimate = estimateReview(r.dir);
          assert.equal(estimate.empty, false);
          assert.equal(estimate.size, null);
          assert.equal(estimate.recommendedMode, 'background');
        }
        assert.equal(swapped, true);
        assert.equal(readOutside, false);
      } finally {
        if (swapped) {
          fs.unlinkSync(parent);
          fs.renameSync(moved, parent);
        }
      }
    }
  } finally {
    fs.openSync = open;
    fs.readFileSync = read;
    fs.readSync = readChunk;
    fs.rmSync(outside, { recursive: true, force: true });
    r.done();
  }
});


test('untracked binary capture reads a bounded prefix and discards text before late binary bytes', async () => {
  const r = makeRepo();
  const read = fs.readSync;
  const readAll = fs.readFileSync;
  try {
    const size = 8 * 1024 * 1024;
    const blob = Buffer.alloc(size, 'x');
    const file = path.join(r.dir, 'binary');
    const samples = [
      { offset: 0, byte: 0, limit: 64 * 1024 },
      { offset: 64 * 1024 + 10, byte: 0, limit: 2 * 64 * 1024 },
      { offset: 64 * 1024 + 10, byte: 0xff, limit: 2 * 64 * 1024 },
    ];
    for (const { offset, byte, limit } of samples) {
      blob[offset] = byte;
      fs.writeFileSync(file, blob);
      const entry = fs.statSync(file);
      const isEntry = (fd) => {
        const actual = fs.fstatSync(fd);
        return actual.ino === entry.ino && actual.dev === entry.dev;
      };
      let bytes = 0;
      fs.readFileSync = (fd, ...args) => {
        const contents = readAll(fd, ...args);
        if (typeof fd === 'number' && isEntry(fd)) bytes = Buffer.byteLength(contents);
        return contents;
      };
      fs.readSync = (fd, ...args) => {
        const count = read(fd, ...args);
        if (isEntry(fd)) bytes += count;
        return count;
      };
      const material = await captureText(reviewInput(r.dir));
      assert.match(material, /"binary" \(binary file; unavailable for line review\)/);
      assert.doesNotMatch(material, /xxxxx/);
      assert.ok(bytes > 0 && bytes <= limit, `binary at ${offset} consumed ${bytes} bytes`);
      blob[offset] = 'x'.charCodeAt(0);
    }
  } finally {
    fs.readSync = read;
    fs.readFileSync = readAll;
    r.done();
  }
});
