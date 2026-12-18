import { spawnSync } from 'node:child_process';

// Repository-derived arguments never pass through a shell.
function git(args, cwd) {
  // untracked files can make `status` output far larger than the 1 MiB default
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export class TargetError extends Error {}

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

// True when the working tree has anything at all, including untracked files.
// .cc-plugin/ needs no special case: it ignores itself.
export function hasWorkingTreeChanges(cwd) {
  const res = git(['status', '--porcelain', '--untracked-files=all'], cwd);
  if (res.status !== 0) throw new TargetError(`git status failed: ${(res.stderr || res.error?.message || '').trim()}`);
  return res.stdout.trim().length > 0;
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
  if (!hasHead(cwd)) {
    throw new TargetError('This repository has no commits yet, so there is no comparison base for a branch review.');
  }
  if (!isValidRef(baseRef)) throw new TargetError(`Invalid base ref: ${baseRef}`);
  if (git(['rev-parse', '--verify', '--quiet', `${resolveAs}^{commit}`], cwd).status !== 0) {
    throw new TargetError(`Base ref "${baseRef}" does not exist.`);
  }
  const mb = git(['merge-base', 'HEAD', resolveAs], cwd);
  if (mb.status !== 0 || !mb.stdout.trim()) {
    throw new TargetError(`HEAD and "${baseRef}" have no common ancestor, so there is no merge-base to compare from.`);
  }
  return { mode: 'branch', label: `branch diff against ${baseRef}`, baseRef, mergeBase: mb.stdout.trim(), explicit };
}

// --base wins over --scope. Throws TargetError for unusable targets.
export function resolveReviewTarget(cwd, { base = null, scope = 'auto' } = {}) {
  if (!isGitRepository(cwd)) throw new TargetError('This command must run inside a Git repository.');
  if (base != null) return branchTarget(cwd, base, true); // '' is a base too: branchTarget rejects it
  if (!SCOPES.includes(scope)) {
    throw new TargetError(`Unsupported review scope "${scope}". Use one of: ${SCOPES.join(', ')}, or pass --base <ref>.`);
  }
  const workingTree = (explicit) => ({ mode: 'working-tree', label: 'working tree diff', explicit });
  if (scope === 'working-tree') return workingTree(true);
  if (scope === 'branch') return defaultBranchTarget(cwd, true);
  if (hasWorkingTreeChanges(cwd)) return workingTree(false);
  if (!hasHead(cwd)) {
    throw new TargetError(
      'This repository has no commits yet and the working tree is clean, so there is no comparison base.',
    );
  }
  return defaultBranchTarget(cwd, false);
}

// Whether the resolved target contains anything to review.
export function targetHasChanges(cwd, target) {
  if (target.mode === 'working-tree') return hasWorkingTreeChanges(cwd);
  // `git diff --quiet` answers with 0 (no diff) or 1 (diff); anything else is a git failure, not an empty target.
  const res = git(['diff', '--quiet', `${target.mergeBase}..HEAD`], cwd);
  if (res.status !== 0 && res.status !== 1) throw new TargetError(`git diff failed: ${(res.stderr || res.error?.message || '').trim()}`);
  return res.status === 1;
}

// Rough size for the skill's wait/background question is estimated by the skill itself;
// this text is what the adversarial prompt gets as repository context.
export function describeTarget(target) {
  if (target.mode === 'working-tree') {
    return [
      'Scope: the working tree (staged, unstaged and untracked changes).',
      'Inspect it yourself with read-only commands: `git status --short --untracked-files=all`,',
      '`git diff --cached`, `git diff`, and read untracked files directly.',
    ].join('\n');
  }
  return [
    `Scope: this branch compared to ${target.baseRef}, from their fork point (merge-base ${target.mergeBase}).`,
    `Inspect it yourself with read-only commands: \`git diff ${target.mergeBase} HEAD\` and \`git log ${target.mergeBase}..HEAD\`.`,
    `Compare from the fork point (${target.mergeBase}) only; do not diff against the current tip of ${target.baseRef}.`,
  ].join('\n');
}
