import { isUtf8 } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Repository-derived arguments never pass through a shell.
function git(args, cwd, encoding = 'utf8') {
  // untracked files can make `status` output far larger than the 1 MiB default
  return spawnSync('git', args, { cwd, encoding, maxBuffer: 64 * 1024 * 1024 });
}

export class TargetError extends Error {}

const gitFailure = (command, result) =>
  new TargetError(`git ${command} failed: ${(result.stderr?.toString() || result.error?.message || '').trim()}`);
const utf8 = (bytes) => isUtf8(bytes) ? bytes.toString('utf8') : null;

function requireUtf8(bytes, source) {
  const text = utf8(bytes);
  if (text === null) throw new TargetError(`${source} must be valid UTF-8.`);
  return text;
}

export function isGitRepository(cwd = process.cwd()) {
  return git(['rev-parse', '--show-toplevel'], cwd).status === 0;
}

// Workspace root: where .cc-plugin/ lives and Claude's working directory.
// `--show-toplevel` is per worktree, so every worktree gets its own state.
export function getRepoRoot(cwd = process.cwd()) {
  const res = git(['rev-parse', '--show-toplevel'], cwd);
  // only the line terminator goes: a directory name may legitimately end in a space
  if (res.status === 0 && res.stdout) return res.stdout.replace(/\r?\n$/, '');
  return cwd;
}

export function hasHead(cwd) {
  return git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd).status === 0;
}

function workingTreeStatus(cwd) {
  const res = git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd, 'buffer');
  if (res.status !== 0) throw gitFailure('status', res);
  return res.stdout;
}

// .cc-plugin/ needs no special case because it ignores itself.
export function hasWorkingTreeChanges(cwd) {
  return workingTreeStatus(cwd).length > 0;
}

// Refs end up in a prompt that Claude may run through a shell: plain ref characters only.
export function isValidRef(ref) {
  return typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref);
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(['symbolic-ref', 'refs/remotes/origin/HEAD'], cwd);
  if (symbolic.status === 0) {
    const head = symbolic.stdout.trim();
    if (head.startsWith('refs/remotes/origin/')) {
      const name = head.replace('refs/remotes/origin/', '');
      // origin/HEAD says what the remote's default is; the local branch of that name may not exist.
      return git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], cwd).status === 0 ? name : `origin/${name}`;
    }
  }
  for (const candidate of ['main', 'master', 'trunk']) {
    if (git(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], cwd).status === 0) return candidate;
    if (git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${candidate}`], cwd).status === 0) {
      return `origin/${candidate}`;
    }
  }
  throw new TargetError(
    'Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.',
  );
}

// The full ref behind a name detectDefaultBranch returned (`main` or `origin/main`).
const fullRef = (name) => (name.startsWith('origin/') ? `refs/remotes/${name}` : `refs/heads/${name}`);
const defaultBranchTarget = (cwd, explicit) => {
  const name = detectDefaultBranch(cwd);
  return branchTarget(cwd, name, explicit, fullRef(name));
};

const SCOPES = ['auto', 'working-tree', 'branch'];

// Branch targets need a comparison base: commits, a resolvable ref and a merge-base.
// Each failure names its cause so it is never mistaken for "nothing to review".
// `resolveAs` is what git is asked about; for the detected default branch it is the full ref, so a tag with
// the same name cannot win. `baseRef` stays the display name.
function branchTarget(cwd, baseRef, explicit, resolveAs = baseRef) {
  const head = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], cwd);
  if (head.status !== 0) {
    throw new TargetError('This repository has no commits yet, so there is no comparison base for a branch review.');
  }
  if (!isValidRef(baseRef)) throw new TargetError(`Invalid base ref: ${baseRef}`);
  const base = git(['rev-parse', '--verify', '--quiet', `${resolveAs}^{commit}`], cwd);
  if (base.status !== 0) throw new TargetError(`Base ref "${baseRef}" does not exist.`);
  const headSha = head.stdout.trim();
  const mb = git(['merge-base', headSha, base.stdout.trim()], cwd);
  if (mb.status !== 0 || !mb.stdout.trim()) {
    throw new TargetError(`HEAD and "${baseRef}" have no common ancestor, so there is no merge-base to compare from.`);
  }
  return { mode: 'branch', label: `branch diff against ${baseRef}`, baseRef, mergeBase: mb.stdout.trim(), headSha, explicit };
}

// --base wins over --scope. Throws TargetError for unusable targets.
function resolveReview(cwd, { base = null, scope = 'auto' } = {}) {
  if (!isGitRepository(cwd)) throw new TargetError('This command must run inside a Git repository.');
  if (base != null) return { target: branchTarget(cwd, base, true) };
  if (!SCOPES.includes(scope)) {
    throw new TargetError(`Unsupported review scope "${scope}". Use one of: ${SCOPES.join(', ')}, or pass --base <ref>.`);
  }
  if (scope === 'branch') return { target: defaultBranchTarget(cwd, true) };
  const status = workingTreeStatus(cwd);
  if (scope === 'working-tree' || status.length) {
    return { target: { mode: 'working-tree', label: 'working tree diff', explicit: scope === 'working-tree' }, status };
  }
  if (!hasHead(cwd)) {
    throw new TargetError(
      'This repository has no commits yet and the working tree is clean, so there is no comparison base.',
    );
  }
  return { target: defaultBranchTarget(cwd, false) };
}

export function resolveReviewTarget(cwd, options) {
  return resolveReview(cwd, options).target;
}

const comparison = (target) => [target.mergeBase, target.headSha];
const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv'];

// Whether the resolved target contains anything to review.
export function targetHasChanges(cwd, target) {
  if (target.mode === 'working-tree') return hasWorkingTreeChanges(cwd);
  const res = git(['diff', ...DIFF_OPTIONS, '--quiet', ...comparison(target), '--'], cwd);
  if (res.status !== 0 && res.status !== 1) throw gitFailure('diff', res);
  return res.status === 1;
}

function untrackedPaths(status) {
  if (!status?.length) return [];
  const records = requireUtf8(status, 'Paths in Git status').split('\0').slice(0, -1);
  const untracked = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith('?? ')) untracked.push(record.slice(3));
    if (/[RC]/.test(record.slice(0, 2))) i++; // porcelain -z puts the original path in the next record
  }
  return untracked;
}

export function reviewInput(cwd, options) {
  const root = getRepoRoot(cwd);
  const captureStartedAt = new Date().toISOString();
  const { target, status } = resolveReview(root, options);
  const empty = status ? !status.length : !targetHasChanges(root, target);
  return { root, target, empty, captureStartedAt, status };
}

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
// Darwin sys/fcntl.h: refuse symlinks throughout the path, but open a leaf link itself.
const DARWIN_NOFOLLOW_ANY = 0x20000000;
const DARWIN_OPEN_SYMLINK = 0x00200000;

function withOpen(file, flags, read) {
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | flags);
  try {
    return read(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function linkValue(file) {
  return requireUtf8(fs.readlinkSync(file, { encoding: 'buffer' }), 'Symbolic link value');
}

function withUntrackedFile(root, file, read) {
  const absolute = path.join(root, file);
  const openEntry = (name, flags) => withOpen(name, flags, (fd) => {
    const opened = fs.fstatSync(fd);
    if (opened.isSymbolicLink()) {
      const link = linkValue(name);
      // Darwin readlink takes a name. Discard the value if the name changed during the read.
      const named = fs.lstatSync(name);
      if (named.dev !== opened.dev || named.ino !== opened.ino) throw new TargetError('Symbolic link changed during capture.');
      return { link };
    }
    if (!opened.isFile()) throw new TargetError(`Unsupported untracked file type: ${JSON.stringify(file)}`);
    return read(fd);
  });
  if (process.platform === 'darwin') return openEntry(absolute, DARWIN_NOFOLLOW_ANY | DARWIN_OPEN_SYMLINK);

  // Linux: verify the opened parent through procfs and use that same directory for the leaf.
  const parent = path.dirname(absolute);
  return withOpen(parent, O_DIRECTORY | O_NOFOLLOW, (fd) => {
    const anchor = `/proc/self/fd/${fd}`;
    if (linkValue(anchor) !== parent) throw new TargetError('The parent directory is outside the workspace or has moved.');
    const name = path.join(anchor, path.basename(absolute));
    if (fs.lstatSync(name).isSymbolicLink()) return { link: linkValue(name) };
    return openEntry(name, O_NOFOLLOW);
  });
}

const CHUNK_BYTES = 64 * 1024;

function scanUntracked(fd, onChunk) {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let lastByte;
  for (;;) {
    const count = fs.readSync(fd, buffer, 0, buffer.length, null);
    const chunk = buffer.subarray(0, count);
    if (chunk.includes(0)) return { binary: true };
    try {
      decoder.decode(chunk, { stream: count !== 0 });
    } catch {
      return { binary: true };
    }
    if (count === 0) return { lastByte };
    onChunk(chunk);
    lastByte = chunk[count - 1];
  }
}

function measureUntracked(fd) {
  let lines = 0;
  const { binary, lastByte } = scanUntracked(fd, (chunk) => {
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines++;
  });
  return binary ? { binary } : { added: lines + Number(lastByte !== undefined && lastByte !== 10) };
}

const WAIT_MAX_PATHS = 2;
const WAIT_MAX_LINES = 200;

function reviewSize({ root, target, status }) {
  let untracked;
  try {
    untracked = untrackedPaths(status);
  } catch (error) {
    if (error instanceof TargetError) return null;
    throw error;
  }
  const layers = target.mode === 'branch' ? [comparison(target)] : [['--cached'], []];
  const files = new Set(untracked);
  let added = 0;
  let deleted = 0;
  let binary = false;
  for (const layer of layers) {
    const diff = git(['diff', ...DIFF_OPTIONS, '--numstat', '-z', ...layer, '--'], root, 'buffer');
    if (diff.status !== 0) return null;
    const text = utf8(diff.stdout);
    if (text === null) return null;
    const records = text.split('\0');
    for (let i = 0; i < records.length - 1; i++) {
      const [, plus, minus, file] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[i]);
      if (file) files.add(file);
      else { // Git encodes a rename or copy as an empty path, then two separate paths.
        files.add(records[++i]);
        files.add(records[++i]);
      }
      binary ||= plus === '-' || minus === '-';
      if (plus !== '-') added += Number(plus);
      if (minus !== '-') deleted += Number(minus);
    }
  }
  for (const file of untracked) {
    let contents;
    try {
      contents = withUntrackedFile(root, file, measureUntracked);
    } catch {
      return null;
    }
    binary ||= Boolean(contents.binary);
    if (contents.link !== undefined) added++;
    else if (!contents.binary) added += contents.added;
  }
  return { paths: files.size, added: binary ? null : added, deleted: binary ? null : deleted, binary };
}

export function estimateReview(cwd, options) {
  const input = reviewInput(cwd, options);
  const { target, empty } = input;
  const size = empty ? { paths: 0, added: 0, deleted: 0, binary: false } : reviewSize(input);
  const small = size && !size.binary && size.paths <= WAIT_MAX_PATHS && size.added + size.deleted <= WAIT_MAX_LINES;
  return { target, empty, size, recommendedMode: empty ? null : (small ? 'wait' : 'background') };
}

async function writeDiff(root, args, fd) {
  const git = spawn('git', ['diff', ...DIFF_OPTIONS, ...args, '--'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let error;
  let stderr = '';
  git.once('error', (e) => { error = e; });
  git.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  const closed = new Promise((resolve) => git.once('close', resolve));

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const validate = (chunk, stream) => {
    try {
      decoder.decode(chunk, { stream });
    } catch {
      throw new TargetError('Fixed Git diff must be valid UTF-8.');
    }
  };
  let empty = true;
  try {
    for await (const chunk of git.stdout) {
      validate(chunk, true);
      fs.writeFileSync(fd, chunk);
      empty = false;
    }
  } catch (e) {
    git.kill();
    await closed;
    if (e instanceof TargetError || !error) throw e;
    throw gitFailure('diff', { stderr, error });
  }
  if (await closed !== 0) throw gitFailure('diff', { stderr, error });
  validate(undefined, false);
  if (empty) fs.writeFileSync(fd, '(none)\n');
}

function writeUntracked(root, file, out) {
  const label = JSON.stringify(file);
  const heading = `\n### ${label}`;
  try {
    const { link } = withUntrackedFile(root, file, (fd) => {
      const start = fs.fstatSync(out).size;
      fs.writeFileSync(out, `${heading}\n`);
      const { binary, lastByte } = scanUntracked(fd, (chunk) => fs.writeFileSync(out, chunk));
      if (binary || lastByte === undefined) {
        // The output descriptor is append-only, so truncating discards any text already written.
        fs.ftruncateSync(out, start);
        const note = binary ? 'binary file; unavailable for line review' : 'empty file';
        fs.writeFileSync(out, `${heading} (${note})\n`);
      } else if (lastByte !== 10) {
        fs.writeFileSync(out, '\n\\ No LF at end of file\n');
      }
      return {};
    });
    if (link !== undefined) fs.writeFileSync(out, `${heading} (symbolic link to ${JSON.stringify(link)})\n`);
  } catch (error) {
    throw new TargetError(`Cannot capture untracked path ${label}: ${error.message}`);
  }
}

// The destination is an append-only descriptor for the unpublished material.
export async function captureReviewInput({ root, target, status }, fd) {
  if (target.mode === 'branch') return writeDiff(root, comparison(target), fd);
  const untracked = untrackedPaths(status);
  fs.writeFileSync(fd, '## Staged changes\n');
  await writeDiff(root, ['--cached'], fd);
  fs.writeFileSync(fd, '\n## Unstaged changes\n');
  await writeDiff(root, [], fd);
  fs.writeFileSync(fd, '\n## Untracked files\n');
  if (!untracked.length) fs.writeFileSync(fd, '(none)\n');
  for (const file of untracked) writeUntracked(root, file, fd);
}

export function describeTarget(target) {
  if (target.mode === 'working-tree') return 'Scope: the working tree (staged, unstaged and untracked changes).';
  return `Scope: this branch compared to ${target.baseRef}, from their fork point (merge-base ${target.mergeBase}) to commit ${target.headSha}.`;
}
