import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeSandbox, root } from './helpers.mjs';

const promptOf = (call) => call.argv.at(-1);
const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const reviewRun = (sb, args, fake = { answer: 'review text' }) => sb.run(args, { env: sb.env({ fake }) });
const WORKING_TREE_SCOPE = /Scope: the working tree \(staged, unstaged and untracked changes\)/;

function featureBranch(sb) {
  sb.git(['checkout', '-q', '-b', 'feature']);
  sb.write('b.txt', 'b\n');
  sb.git(['add', '.']);
  sb.git(['commit', '-q', '-m', 'b']);
}

// --- 5.1 target resolution through the CLI ---------------------------------------

test('5.1 the four targets; the stub receives the resolved scope', () => {
  const sb = makeSandbox();
  try {
    featureBranch(sb);
    const mb = sb.git(['merge-base', 'HEAD', 'main']);
    const branchScope = (p) => {
      assert.match(p, /Target: branch diff against main/);
      assert.ok(p.includes(`git diff ${mb} HEAD`), 'the prompt compares from the resolved merge-base, not the moving ref');
      assert.ok(p.includes(`git log ${mb}..HEAD`));
    };
    // clean tree -> branch diff against main (auto)
    let r = reviewRun(sb, ['review', '--json']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    branchScope(promptOf(sb.runs().at(-1)));
    assert.equal(sb.readJob(sb.jobIds().at(-1), 'job.json').target.label, 'branch diff against main');
    // untracked file -> working tree
    sb.write('u.txt', 'u');
    reviewRun(sb, ['review', '--json']);
    assert.match(promptOf(sb.runs().at(-1)), WORKING_TREE_SCOPE);
    // --scope branch overrides the dirty tree
    reviewRun(sb, ['review', '--json', '--scope', 'branch']);
    branchScope(promptOf(sb.runs().at(-1)));
    // --base wins over --scope working-tree
    reviewRun(sb, ['review', '--json', '--base', 'main', '--scope', 'working-tree']);
    branchScope(promptOf(sb.runs().at(-1)));
    reviewRun(sb, ['review', '--json', '--scope', 'working-tree']);
    assert.match(promptOf(sb.runs().at(-1)), WORKING_TREE_SCOPE);
    assert.equal(sb.runs().length, 5);
  } finally {
    sb.cleanup();
  }
});

test('5.1 empty targets exit 0 without calling claude', () => {
  const sb = makeSandbox();
  try {
    for (const args of [['review'], ['review', '--base', 'main'], ['review', '--scope', 'working-tree'], ['adversarial-review']]) {
      const r = reviewRun(sb, args);
      assert.equal(r.status, 0, args.join(' '));
      assert.match(r.stdout, /Nothing to review/);
    }
    assert.equal(sb.runs().length, 0);
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});

test('5.1 unresolvable targets fail with their cause and never call claude', () => {
  const sb = makeSandbox();
  try {
    const bad = reviewRun(sb, ['review', '--base', 'no-such-branch']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /does not exist/);
    assert.doesNotMatch(bad.stderr + bad.stdout, /Nothing to review/);
    const scope = reviewRun(sb, ['review', '--scope', 'everything']);
    assert.match(scope.stderr, /auto, working-tree, branch/);
    const nogit = sb.run(['review'], { cwd: sb.tmp });
    assert.notEqual(nogit.status, 0);
    assert.match(nogit.stderr, /inside a Git repository/);
    assert.equal(sb.runs().length, 0);
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});

test('5.1 repository without commits: clean tree errors, staged or untracked content is reviewed', () => {
  const sb = makeSandbox({ commit: false });
  try {
    const clean = reviewRun(sb, ['review']);
    assert.notEqual(clean.status, 0);
    assert.match(clean.stderr, /no commits yet/);
    assert.equal(sb.runs().length, 0);
    sb.write('staged.txt', 's');
    sb.git(['add', 'staged.txt']);
    for (const args of [['review'], ['review', '--scope', 'working-tree']]) {
      const r = reviewRun(sb, args);
      assert.equal(r.status, 0, r.stderr);
    }
    sb.git(['rm', '-q', '--cached', 'staged.txt']);
    assert.equal(reviewRun(sb, ['review']).status, 0, 'untracked only');
    assert.equal(sb.runs().length, 3);
  } finally {
    sb.cleanup();
  }
});

test('5.1 .cc-plugin records neither count as changes nor hide a branch diff', () => {
  const sb = makeSandbox();
  try {
    sb.run(['rescue', '--wait', '--json', 'make some state'], { env: sb.env({ fake: {} }) });
    assert.ok(sb.jobIds().length > 0);
    const nothing = reviewRun(sb, ['review']);
    assert.match(nothing.stdout, /Nothing to review/);
    assert.equal(sb.runs().length, 1, 'only the rescue ran');
    featureBranch(sb);
    const branch = reviewRun(sb, ['review', '--json']);
    assert.equal(branch.status, 0, branch.stderr);
    assert.ok(promptOf(sb.runs().at(-1)).includes(`git diff ${sb.git(['merge-base', 'HEAD', 'main'])} HEAD`));
  } finally {
    sb.cleanup();
  }
});

// --- 5.2 ----------------------------------------------------------------------------

test('5.2 review uses its own prompt in plan mode: plain text, no schema, scope written in', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const r = reviewRun(sb, ['review', '--wait'], { answer: 'Found: a.js:3 high severity' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Target: working tree diff\n\nFound: a\.js:3 high severity/);
    const call = sb.runs()[0];
    const argv = call.argv;
    assert.equal(flagValue(argv, '--permission-mode'), 'plan');
    for (const flag of ['--json-schema', '--model', '--effort', '--resume']) assert.ok(!argv.includes(flag), flag);
    assert.ok(argv.includes('--session-id'));
    const prompt = promptOf(call);
    assert.doesNotMatch(prompt, /\/code-review/);
    assert.doesNotMatch(prompt, /\{\{\w+\}\}/);
    assert.match(prompt, /You are Claude/);
    assert.match(prompt, /STRICT RULE — READ ONLY/);
    assert.match(prompt, /Target: working tree diff/);
    assert.match(prompt, WORKING_TREE_SCOPE);
    assert.match(prompt, /git diff --cached/);
    assert.match(prompt, /untracked/);
    assert.doesNotMatch(prompt, /\bmain\b.*\.\.\./, 'a working-tree prompt compares with no ref');
    assert.doesNotMatch(prompt, /kimi/i);
    assert.match(prompt, /Read only the files the target lists/);
    assert.match(prompt, /must not mention, list or hint at problems outside the scope/);
    // review jobs carry no resume command
    assert.doesNotMatch(r.stdout, /claude --resume/);
  } finally {
    sb.cleanup();
  }
});

test('5.2 a branch target writes the base ref and the fork-point comparison into the prompt', () => {
  const sb = makeSandbox();
  try {
    featureBranch(sb);
    sb.git(['branch', 'base', 'main']);
    const mergeBase = sb.git(['merge-base', 'HEAD', 'base']);
    const r = reviewRun(sb, ['review', '--wait', '--base', 'base']);
    assert.equal(r.status, 0, r.stderr);
    const call = sb.runs()[0];
    const prompt = promptOf(call);
    assert.match(prompt, /Target: branch diff against base/);
    assert.ok(prompt.includes(`git diff ${mergeBase} HEAD`));
    assert.ok(prompt.includes(`merge-base ${mergeBase}`));
    assert.match(prompt, /fork point/);
    assert.doesNotMatch(prompt, /--cached/, 'a branch prompt does not point at the working tree');
    assert.equal(flagValue(call.argv, '--permission-mode'), 'plan');
    assert.ok(!call.argv.includes('--json-schema'));
  } finally {
    sb.cleanup();
  }
});

test('5.2 focus text is refused with a pointer to adversarial-review', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const r = reviewRun(sb, ['review', '看看缓存设计']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /adversarial-review 看看缓存设计/);
    assert.equal(sb.runs().length, 0);
    assert.deepEqual(sb.jobIds(), []);
  } finally {
    sb.cleanup();
  }
});

// --- 5.4 ----------------------------------------------------------------------------

const REVIEW = {
  verdict: 'needs-attention',
  summary: 'Ship blocker found.',
  findings: [{ severity: 'high', title: 'Race in cache', body: 'Two writers.', file: 'cache.js', line_start: 4, line_end: 9, confidence: 0.8, recommendation: 'Lock it.' }],
  next_steps: ['Add a lock'],
};

test('5.4 adversarial-review: prompt carries scope and focus, schema goes through --json-schema', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const focus = '质疑重试策略 --model 不是参数';
    let r = reviewRun(sb, ['adversarial-review', '--json', '--wait', ...focus.split(' ')], { structured: REVIEW });
    assert.equal(r.status, 0, r.stderr);
    let call = sb.runs().at(-1);
    let prompt = promptOf(call);
    assert.match(prompt, /Target: working tree diff/);
    assert.match(prompt, /git diff --cached/);
    assert.ok(prompt.includes(`User focus: ${focus}`), 'focus text is passed verbatim');
    assert.doesNotMatch(prompt, /\{\{\w+\}\}/);
    assert.match(prompt, /You are Claude/);
    assert.equal(flagValue(call.argv, '--permission-mode'), 'plan');
    const { $schema, ...expectedSchema } = JSON.parse(fs.readFileSync(path.join(root, 'runtime/schemas/review-output.schema.json'), 'utf8'));
    assert.ok($schema, 'the shipped schema file is unchanged');
    assert.deepEqual(JSON.parse(flagValue(call.argv, '--json-schema')), expectedSchema, 'the real CLI rejects the $schema key');
    assert.ok(!call.argv.includes('--model'));

    sb.git(['checkout', '-q', '-b', 'feature']);
    sb.git(['add', '.']);
    sb.git(['commit', '-q', '-m', 'c']);
    const base = sb.git(['merge-base', 'HEAD', 'main']);
    r = reviewRun(sb, ['adversarial-review', '--json', '--base', 'main', 'attack', 'the', 'cache'], { structured: REVIEW });
    assert.equal(r.status, 0, r.stderr);
    prompt = promptOf(sb.runs().at(-1));
    assert.match(prompt, /Target: branch diff against main/);
    assert.ok(prompt.includes(`git diff ${base} HEAD`));
    assert.ok(prompt.includes(`merge-base ${base}`));
    assert.match(prompt, /fork point/);
    assert.ok(prompt.includes('User focus: attack the cache'));
    // no focus: the placeholder sentence is used
    reviewRun(sb, ['adversarial-review', '--base', 'main'], { structured: REVIEW });
    assert.match(promptOf(sb.runs().at(-1)), /User focus: No extra focus provided\./);
  } finally {
    sb.cleanup();
  }
});

test('5.4 adversarial-review: structured output is rendered, bad output falls back to the raw answer', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const ok = reviewRun(sb, ['adversarial-review', '--json'], { structured: REVIEW }).json();
    assert.equal(ok.status, 'completed');
    assert.deepEqual(ok.structured, REVIEW);
    assert.match(ok.text, /Verdict: needs-attention/);
    assert.match(ok.text, /\[high\] Race in cache \(cache\.js:4-9\)/);
    assert.match(ok.text, /Recommendation: Lock it\./);
    assert.match(ok.text, /Next steps:\n- Add a lock/);

    const inText = reviewRun(sb, ['adversarial-review', '--json'], { answer: `Here:\n\`\`\`json\n${JSON.stringify(REVIEW)}\n\`\`\`` }).json();
    assert.match(inText.text, /Verdict: needs-attention/);

    const broken = reviewRun(sb, ['adversarial-review', '--json'], { structured: { verdict: 'approve' }, answer: 'just prose' }).json();
    assert.equal(broken.status, 'completed');
    assert.match(broken.text, /did not return valid structured review JSON/);
    assert.match(broken.text, /just prose/);
    const prose = reviewRun(sb, ['adversarial-review'], { answer: 'not json at all' });
    assert.match(prose.stdout, /did not return valid structured review JSON[\s\S]*not json at all/);
  } finally {
    sb.cleanup();
  }
});

test('5.4 adversarial-review: a null finding falls back to the raw answer instead of crashing', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const r = reviewRun(sb, ['adversarial-review', '--json'], { structured: { ...REVIEW, findings: [null] }, answer: 'raw answer text' });
    assert.equal(r.status, 0, r.stderr);
    const out = r.json();
    assert.equal(out.status, 'completed');
    assert.match(out.text, /did not return valid structured review JSON/);
    assert.match(out.text, /raw answer text/);
  } finally {
    sb.cleanup();
  }
});

test('5.4 adversarial-review and review honor --background', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const r = reviewRun(sb, ['adversarial-review', '--json', '--background', 'focus'], { structured: REVIEW });
    assert.equal(r.status, 0, r.stderr);
    const out = r.json();
    assert.equal(out.status, 'running');
    assert.match(out.statusCommand, /status task-/);
  } finally {
    sb.cleanup();
  }
});

test('F185 a standard review result starts with the resolved target label, Claude\'s answer follows unchanged', () => {
  const sb = makeSandbox();
  try {
    featureBranch(sb);
    // clean tree on a feature branch: branch target
    let r = reviewRun(sb, ['review', '--wait', '--json'], { answer: 'ANSWER ONE' });
    let out = r.json();
    assert.equal(out.text, 'Target: branch diff against main\n\nANSWER ONE\n');
    assert.match(out.result, /^Target: branch diff against main\n\nANSWER ONE$/);
    // the stored result shows the same
    const again = sb.run(['result', out.id, '--json']).json();
    assert.equal(again.text, out.text);
    sb.write('c.txt', 'c');
    r = reviewRun(sb, ['review', '--wait', '--json'], { answer: 'ANSWER TWO' });
    assert.equal(r.json().text, 'Target: working tree diff\n\nANSWER TWO\n');
  } finally {
    sb.cleanup();
  }
});

test('F179 review accepts only its own options; --help and --opt=value are errors that start nothing', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    for (const args of [['review', '--help'], ['review', '--scope=branch'], ['review', '--base=main'], ['review', '--bogus'], ['adversarial-review', '--scope=branch'], ['adversarial-review', '--base=main', 'focus']]) {
      const r = reviewRun(sb, [args[0], '--json', ...args.slice(1)]);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.equal(typeof r.json().error, 'string', args.join(' '));
    }
    assert.match(reviewRun(sb, ['review', '--json', '--scope=branch']).json().error, /--scope <value>/);
    assert.equal(sb.runs().length, 0, 'claude was never called');
    assert.deepEqual(sb.jobIds(), [], 'no job was created');
    // the custom-focus error is kept, and the real options still work
    assert.match(reviewRun(sb, ['review', '--json', 'look at x']).json().error, /adversarial-review/);
    assert.equal(reviewRun(sb, ['review', '--scope', 'working-tree', '--wait', '--json']).status, 0);
    assert.equal(reviewRun(sb, ['adversarial-review', '--scope', 'working-tree', '--wait', '--json']).status, 0);
  } finally {
    sb.cleanup();
  }
});

test('F189 invalid structured_output with an empty plain answer shows the original structured content', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const bad = { ...REVIEW, verdict: 'pass', findings: [{}] };
    const r = reviewRun(sb, ['adversarial-review', '--json'], { structured: bad, answer: '' });
    assert.equal(r.status, 0, r.stderr);
    const out = r.json();
    assert.match(out.text, /did not return valid structured review JSON/);
    assert.ok(out.text.includes(JSON.stringify(bad, null, 2)), out.text);
  } finally {
    sb.cleanup();
  }
});

test('whitespace-only plain answer counts as empty: the raw structured content is shown', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    const bad = { ...REVIEW, verdict: 'pass' };
    const out = reviewRun(sb, ['adversarial-review', '--json'], { structured: bad, answer: '   \n' }).json();
    assert.ok(out.text.includes(JSON.stringify(bad, null, 2)), out.text);
  } finally {
    sb.cleanup();
  }
});

test('--option=value errors keep the JSON contract: one JSON object on stdout, empty stderr, non-zero exit; unknown words still start text', () => {
  const sb = makeSandbox();
  try {
    sb.write('c.txt', 'c');
    for (const args of [['adversarial-review', '--scope=branch', '--json'], ['rescue', '--effort=medium', '--json'], ['review', '--base=main', '--json']]) {
      const r = reviewRun(sb, args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.equal(r.stderr, '', args.join(' '));
      assert.equal(typeof r.json().error, 'string', args.join(' '));
    }
    // an unknown --word still starts the free text, so a later --json is text and not JSON mode
    const text = reviewRun(sb, ['rescue', '--dry-run', '--json', 'x']);
    assert.throws(() => JSON.parse(text.stdout));
  } finally {
    sb.cleanup();
  }
});
