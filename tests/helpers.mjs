// Shared test scaffolding: temp git repo, a PATH with the fake claude, companion runners.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { signalGroup } from '../runtime/lib/proc.mjs';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const COMPANION = path.join(root, 'runtime/claude-companion.mjs');
export const FAKE_CLAUDE = path.join(root, 'tests/fixtures/fake-claude');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 10000, interval = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const SYSTEM_TOOLS = ['git', 'ps', 'sh'];

function whichHost(name) {
  for (const dir of process.env.PATH.split(path.delimiter)) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  throw new Error(`${name} not found on the host PATH`);
}

export function makeSandbox({ withClaude = true, commit = true } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-')));
  const repo = path.join(tmp, 'repo');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  if (withClaude) fs.symlinkSync(FAKE_CLAUDE, path.join(bin, 'claude'));
  fs.symlinkSync(process.execPath, path.join(bin, 'node')); // for the stubs' `env node` shebang
  const git = (args, cwd = repo) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 't']);
  git(['config', 'commit.gpgsign', 'false']);
  if (commit) {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);
  }
  const log = path.join(tmp, 'claude-calls.log');
  const sb = {
    tmp,
    repo,
    bin,
    log,
    git,
    write: (file, text, cwd = repo) => fs.writeFileSync(path.join(cwd, file), text),
    stateDir: (cwd = repo) => path.join(cwd, '.cc-plugin'),
    jobIds: (cwd = repo) => {
      try {
        return fs.readdirSync(path.join(cwd, '.cc-plugin', 'jobs'));
      } catch {
        return [];
      }
    },
    jobFile: (id, name, cwd = repo) => path.join(cwd, '.cc-plugin', 'jobs', id, name),
    readJob: (id, name, cwd = repo) => JSON.parse(fs.readFileSync(path.join(cwd, '.cc-plugin', 'jobs', id, name), 'utf8')),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    // claude invocations that were real runs (not --version / auth status)
    runs: () => sb.calls().filter((c) => c.argv.includes('-p')),
    env(extra = {}) {
      const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_CLAUDE_LOG: log };
      delete env.CODEX_THREAD_ID;
      for (const k of Object.keys(env)) if (k.startsWith('CC_PLUGIN_TEST_') || k === 'FAKE_CLAUDE') delete env[k];
      const { fake, ...rest } = extra;
      if (fake) env.FAKE_CLAUDE = JSON.stringify(fake);
      return Object.assign(env, rest);
    },
    // PATH with only the sandbox bin plus a tools dir holding symlinks to the few system tools the
    // companion uses (git, ps, sh): a real `claude` or `npm` anywhere on the host is invisible.
    bareEnv(extra = {}) {
      const tools = path.join(tmp, 'tools');
      if (!fs.existsSync(tools)) {
        fs.mkdirSync(tools);
        for (const name of SYSTEM_TOOLS) fs.symlinkSync(whichHost(name), path.join(tools, name));
      }
      return { ...sb.env(extra), PATH: `${bin}${path.delimiter}${tools}` };
    },
    run(args, { cwd = repo, env, input, timeout = 30000 } = {}) {
      const r = spawnSync(process.execPath, [COMPANION, ...args], { cwd, env: env ?? sb.env(), encoding: 'utf8', input, timeout });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: () => JSON.parse(r.stdout) };
    },
    // async variant: the process keeps running while the test does other things
    start(args, { cwd = repo, env } = {}) {
      const child = spawn(process.execPath, [COMPANION, ...args], { cwd, env: env ?? sb.env(), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      const done = new Promise((resolve) =>
        child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr, json: () => JSON.parse(stdout) })),
      );
      return { child, done };
    },
    cleanup() {
      // kill anything still alive in a job process group, then remove the sandbox
      for (const dir of [repo, path.join(tmp, 'wt2')]) {
        for (const id of sb.jobIds(dir)) {
          try {
            const job = JSON.parse(fs.readFileSync(sb.jobFile(id, 'job.json', dir), 'utf8'));
            signalGroup(job.group, 'SIGKILL'); // ownership-checked: a reused pgid is left alone
          } catch {
            // gone already
          }
        }
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
  return sb;
}
