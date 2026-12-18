import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { makeSandbox, root } from './helpers.mjs';

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

const cli = fs.readFileSync(path.join(root, 'docs/cli.md'), 'utf8');

function unwrapProse(text) {
  return text.replace(/\r\n/g, '\n')
    .replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '')
    .split(/\n(?:[ \t]*\n)+/)
    .map((paragraph) => paragraph.replace(/\n(?![ \t]*(?:(?:[-+*]|\d+[.)]|#{1,6}|>)[ \t]|\|))[ \t]*/g, ' '))
    .join('\n\n');
}

const prose = unwrapProse(readme);
const reference = unwrapProse(cli);

test('README prose checks allow soft wraps within paragraphs and list items', () => {
  const wrapped = 'A paragraph\ncontinued.\n\n- First item\n  continued.\n- Second item';
  assert.equal(unwrapProse(wrapped), 'A paragraph continued.\n\n- First item continued.\n- Second item');
});

test('README uses the installed skill names and marketplace selector', () => {
  const market = JSON.parse(fs.readFileSync(path.join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  assert.ok(readme.includes(`codex plugin add ${plugin.name}@${market.name}`));
  assert.ok(readme.includes('](docs/cli.md)'));
  const examples = [...readme.matchAll(/\$claude-code:([a-z-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(examples)].sort(), fs.readdirSync(path.join(root, 'skills')).sort());
  assert.doesNotMatch(cli, /--resume-job/);
});

// In document order, result finds the previous Rescue and cancel finds no active job.
const EXPECTED_EXIT = {
  setup: 0,
  review: 0,
  'review-estimate': 0,
  'adversarial-review': 0,
  rescue: 0,
  'resume-candidate': 0,
  status: 0,
  result: 0,
  cancel: 1,
};

test('9.3 CLI reference command blocks run verbatim', () => {
  const commands = [...cli.matchAll(/```bash\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1].split('\n'))
    .filter((l) => l.startsWith('node runtime/claude-companion.mjs'));
  assert.deepEqual(new Set(commands.map((line) => line.split(/\s+/)[2])), new Set(Object.keys(EXPECTED_EXIT)));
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

test('README distinguishes explicit handoff from proactive collaboration', () => {
  assert.match(prose, /显式委派.*按原文执行并验证.*原样返回/);
  assert.match(prose, /主动协作.*明确收益.*核实结果/);
  assert.match(prose, /每次调用都重新判断写权限/);
});

test('review guidance covers automatic scope, estimates and mode selection', () => {
  assert.match(prose, /--scope auto.*有未提交改动时只审工作区/);
  assert.match(prose, /2 个路径.*200 行.*不含二进制/);
  assert.match(prose, /重新确定范围.*保留.*执行方式/);
  assert.match(reference, /review-estimate --json/);
  assert.match(reference, /估算报错或目标为空.*不提问、不启动 Claude/);
  assert.match(reference, /没有可用响应.*默认后台.*规模未知或宿主无法提问.*默认后台.*只询问一次/);
});

test('documentation explains read-only tools, fixed input and capture limits', () => {
  assert.match(reference, /Read.*Glob.*Grep.*StructuredOutput/);
  assert.match(reference, /review-input\.txt/);
  assert.match(reference, /同时编辑.*不同时刻/);
  assert.match(reference, /Review incomplete.*覆盖范围未知/);
  assert.match(prose, /未跟踪文件的内容/);
  assert.match(prose, /不能通过工具执行命令、运行测试、编辑文件、委派任务或调用外部工具/);
  assert.match(prose, /用户级 hook 仍可能执行/);
  assert.match(prose, /\.cc-plugin.*保存任务/);
});

test('documentation separates workspace discovery from defaults and local record writes', () => {
  assert.match(cli, /^node runtime\/claude-companion\.mjs status --workspace --all$/m);
  assert.match(prose, /当前 Codex 会话.*--workspace.*同一工作树/);
  assert.match(reference, /--workspace.*不能与任务 ID.*--wait.*--timeout-ms/);
  assert.match(reference, /status.*result.*补记.*终态/);
  assert.match(prose, /取消任务会保留记录/);
  assert.match(prose, /50 个已结束且无残留进程的任务/);
});

test('README explains when a background launch collects the original result', () => {
  assert.match(prose, /只要求后台启动.*任务 ID.*同一 ID 的结果/);
  assert.match(prose, /停止等待不会取消任务/);
});
