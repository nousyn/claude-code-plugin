import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { unreadReviewLines } from '../runtime/lib/judge.mjs';
import * as store from '../runtime/lib/store.mjs';
import { makeSandbox, root, waitFor } from './helpers.mjs';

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
      assert.ok(p.includes(`merge-base ${mb}`), 'the prompt names the resolved merge-base');
      assert.ok(p.includes(`commit ${sb.git(['rev-parse', 'HEAD'])}`));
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
    assert.ok(promptOf(sb.runs().at(-1)).includes(`merge-base ${sb.git(['merge-base', 'HEAD', 'main'])}`));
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
    assert.match(r.stdout, /^Target: working tree diff \(captured .+\).*Review incomplete.*\n\nFound: a\.js:3 high severity/);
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
    assert.match(prompt, /Read fixed review material:/);
    assert.match(prompt, /untracked/);
    assert.doesNotMatch(prompt, /\bmain\b.*\.\.\./, 'a working-tree prompt compares with no ref');
    assert.doesNotMatch(prompt, /kimi/i);
    assert.match(prompt, /Use supplementary source only to interpret/);
    assert.match(prompt, /Do not mention, list or hint at out-of-scope problems/);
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
    assert.ok(prompt.includes(`merge-base ${mergeBase}`));
    assert.ok(prompt.includes(`commit ${sb.git(['rev-parse', 'HEAD'])}`));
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
    assert.match(prompt, /Read fixed review material:/);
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
    assert.ok(prompt.includes(`merge-base ${base}`));
    assert.ok(prompt.includes(`commit ${sb.git(['rev-parse', 'HEAD'])}`));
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
    assert.match(out.text, /^Target: branch diff against main \(merge-base [0-9a-f]+, head [0-9a-f]+\).*Review incomplete.*\n\nANSWER ONE\n$/);
    assert.equal(out.result + '\n', out.text);
    // the stored result shows the same
    const again = sb.run(['result', out.id, '--json']).json();
    assert.equal(again.text, out.text);
    sb.write('c.txt', 'c');
    r = reviewRun(sb, ['review', '--wait', '--json'], { answer: 'ANSWER TWO' });
    assert.match(r.json().text, /^Target: working tree diff \(captured .+\).*Review incomplete.*\n\nANSWER TWO\n$/);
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


test('review-estimate resolves like review, needs no Claude, and leaves history untouched', () => {
  const sb = makeSandbox({ withClaude: false });
  try {
    const estimate = (...args) => sb.run(['review-estimate', '--json', ...args], { env: sb.bareEnv() });
    assert.equal(estimate('--base', 'main').json().status, 'empty');
    assert.match(estimate('--base', 'missing').json().error, /does not exist/);
    assert.match(estimate('--scope', 'bad').json().error, /Unsupported review scope/);
    sb.git(['checkout', '-q', '-b', 'feature']);
    sb.write('branch', 'one\ntwo\n');
    sb.git(['add', 'branch']);
    sb.git(['commit', '-qm', 'branch change']);
    const defaultBranch = estimate().json();
    assert.equal(defaultBranch.status, 'ready');
    assert.equal(defaultBranch.target.baseRef, 'main');
    assert.equal(defaultBranch.size.paths, 1);
    sb.write('untracked', 'line\n');
    assert.equal(estimate().json().target.mode, 'working-tree');
    assert.equal(estimate('--base', 'main', '--scope', 'working-tree').json().target.mode, 'branch');
    assert.deepEqual(sb.calls(), []);
    assert.equal(fs.existsSync(sb.stateDir()), false);

    const endedAt = new Date(0).toISOString();
    for (let i = 0; i <= store.MAX_FINISHED_JOBS; i++) {
      const id = `estimate-history-${i}`;
      store.createJobDir(sb.repo, id);
      store.writeJobRecord(sb.repo, id, {
        id, kind: 'review', startedAt: endedAt, recorder: { pid: 999999, lstart: null }, group: null,
      });
      store.writeFinal(sb.repo, id, { status: 'completed', endedAt });
    }
    const history = store.listJobs(sb.repo);
    assert.equal(history.length, store.MAX_FINISHED_JOBS + 1);
    assert.equal(estimate().json().status, 'ready');
    assert.deepEqual(store.listJobs(sb.repo), history);
  } finally {
    sb.cleanup();
  }
});

test('Git paths with invalid UTF-8 make estimates unknown and cannot alias a valid pathname', () => {
  const sb = makeSandbox();
  try {
    // macOS rejects raw non-UTF-8 names, so the Git stub emits the raw Linux-style records.
    sb.write('raw-\uFFFD', 'LEGAL REPLACEMENT CHARACTER\n');
    const git = process.env.PATH.split(path.delimiter).map((dir) => path.join(dir, 'git')).find((file) => fs.existsSync(file));
    const bytes = path.join(sb.tmp, 'raw-output');
    fs.writeFileSync(path.join(sb.bin, 'git'), `#!/bin/sh
if [ "$1" = status ] && [ "$TEST_GIT_COMMAND" = status ]; then exec cat "$TEST_RAW_GIT"; fi
for arg do
  if [ "$arg" = --numstat ] && [ "$TEST_GIT_COMMAND" = numstat ]; then exec cat "$TEST_RAW_GIT"; fi
done
exec "$TEST_REAL_GIT" "$@"
`, { mode: 0o755 });
    const estimate = (command) => sb.run(['review-estimate', '--json'], {
      env: sb.env({ TEST_REAL_GIT: git, TEST_RAW_GIT: bytes, TEST_GIT_COMMAND: command }),
    }).json();

    assert.equal(estimate('normal').size.added, 1);
    fs.writeFileSync(bytes, Buffer.concat([Buffer.from('?? raw-'), Buffer.from([0xe9, 0]), Buffer.from('?? raw-\uFFFD\0')]));
    const status = estimate('status');
    assert.equal(status.status, 'ready');
    assert.equal(status.empty, false);
    assert.equal(status.size, null);
    assert.equal(status.recommendedMode, 'background');
    const review = sb.run(['review', '--json', '--background'], {
      env: sb.env({ TEST_REAL_GIT: git, TEST_RAW_GIT: bytes, TEST_GIT_COMMAND: 'status' }),
    }).json();
    assert.equal(review.status, 'failed');
    assert.match(review.reason, /path.*UTF-8/i);
    assert.equal(fs.existsSync(sb.jobFile(review.id, 'review-input.txt')), false);
    assert.deepEqual(sb.runs(), []);

    fs.writeFileSync(bytes, Buffer.concat([Buffer.from('1\t0\traw-'), Buffer.from([0xe9, 0])]));
    const stat = estimate('numstat');
    assert.equal(stat.status, 'ready');
    assert.equal(stat.empty, false);
    assert.equal(stat.size, null);
    assert.equal(stat.recommendedMode, 'background');
  } finally {
    sb.cleanup();
  }
});

test('valid review target falls back to background when Git cannot produce size statistics', () => {
  const sb = makeSandbox();
  try {
    sb.write('untracked', 'line\n');
    const git = (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, 'git')).find((file) => fs.existsSync(file));
    fs.writeFileSync(path.join(sb.bin, 'git'), '#!/bin/sh\nfor arg do [ "$arg" = --numstat ] && exit 2; done\nexec "$TEST_REAL_GIT" "$@"\n', { mode: 0o755 });
    const r = sb.run(['review-estimate', '--json'], { env: sb.env({ TEST_REAL_GIT: git }) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = r.json();
    assert.equal(out.target.mode, 'working-tree');
    assert.equal(out.status, 'ready');
    assert.equal(out.size, null);
    assert.equal(out.recommendedMode, 'background');
  } finally {
    sb.cleanup();
  }
});


test('both review modes publish the fixed branch and workspace material before Claude can finish', async () => {
  for (const [kind, scope] of [['review', 'branch'], ['adversarial-review', 'working-tree']]) {
    const sb = makeSandbox();
    try {
      const base = sb.git(['rev-parse', 'HEAD']);
      sb.git(['checkout', '-qb', 'feature']);
      sb.write('branch', 'FROZEN COMMIT\n');
      sb.write('delete-me', 'DELETED FILE\n');
      sb.write('rename-me', 'RENAMED FILE\n');
      sb.git(['add', '.']);
      sb.git(['commit', '-qm', 'first']);
      const head = sb.git(['rev-parse', 'HEAD']);
      sb.write('a.txt', 'INDEX CHANGE\n');
      sb.git(['add', 'a.txt']);
      sb.write('a.txt', 'a\n'); // staged/unstaged cancel if combined
      fs.unlinkSync(path.join(sb.repo, 'delete-me'));
      sb.git(['mv', 'rename-me', 'renamed']);
      sb.write('untracked', 'FROZEN UNTRACKED\n');
      const hold = path.join(sb.tmp, 'release');
      const f = { holdFile: hold, answer: 'Raw response.' };
      const args = ['--json', '--scope', scope];
      const result = scope === 'branch'
        ? reviewRun(sb, [kind, ...args, '--background'], f)
        : sb.start([kind, ...args, '--wait'], { env: sb.env({ fake: f }) });
      let id;
      if (scope === 'branch') {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        id = result.json().id;
      } else {
        id = await waitFor(() => sb.jobIds().find((jobId) => fs.existsSync(sb.jobFile(jobId, 'job.json'))));
      }
      const material = fs.readFileSync(sb.jobFile(id, 'review-input.txt'), 'utf8');
      await waitFor(() => sb.runs().length === 1);
      const detail = sb.run(['status', '--json', id]).json();
      assert.match(detail.text, /Target:/);
      if (scope === 'branch') {
        assert.deepEqual([detail.target.baseRef, detail.target.mergeBase, detail.target.headSha], ['main', base, head]);
        assert.match(material, /FROZEN COMMIT/);
        assert.doesNotMatch(material, /INDEX CHANGE|FROZEN UNTRACKED/);
      } else {
        assert.match(material, /\+INDEX CHANGE[\s\S]*-INDEX CHANGE/);
        assert.match(material, /deleted file mode[\s\S]*DELETED FILE/);
        assert.match(material, /rename from rename-me\nrename to renamed/);
        assert.match(material, /FROZEN UNTRACKED/);
        assert.ok(detail.target.captureStartedAt <= detail.target.captureEndedAt);
        assert.match(detail.text, /concurrent edits may combine content from different times/i);
      }
      fs.unlinkSync(path.join(sb.repo, 'untracked'));
      sb.write('a.txt', 'LATER EDIT\n');
      sb.write('branch', 'LATER COMMIT\n');
      sb.write('later', 'LATER UNTRACKED\n');
      sb.git(['add', 'branch']);
      sb.git(['commit', '-qm', 'late']);
      sb.git(['branch', '-f', 'main', 'HEAD']);
      assert.equal(fs.readFileSync(sb.jobFile(id, 'review-input.txt'), 'utf8'), material);
      fs.writeFileSync(hold, '');
      if (scope === 'branch') await waitFor(() => fs.existsSync(sb.jobFile(id, 'final.json')));
      const finished = scope === 'branch' ? sb.run(['result', '--json', id]).json() : (await result.done).json();
      assert.equal(finished.status, 'completed');
      assert.deepEqual(finished.target, detail.target);
      assert.match(finished.text, /^Target:/);
      assert.match(finished.text, /Raw response\./);
    } finally {
      sb.cleanup();
    }
  }
});

test('a workspace capture failure is recorded without launching Claude or leaving a running job', () => {
  const sb = makeSandbox();
  try {
    sb.write('vanishes', 'present at selection');
    const git = (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, 'git')).find((file) => fs.existsSync(file));
    fs.writeFileSync(path.join(sb.bin, 'git'), '#!/bin/sh\n"$TEST_REAL_GIT" "$@"\ncode=$?\n[ "$1" != status ] || /bin/rm -f vanishes\nexit "$code"\n', { mode: 0o755 });
    const run = sb.run(['review', '--json', '--background'], { env: sb.env({ TEST_REAL_GIT: git }) });
    assert.equal(run.status, 1);
    const failed = run.json();
    assert.equal(failed.status, 'failed');
    assert.match(failed.text, /Cannot capture untracked path "vanishes"/);
    assert.equal(sb.readJob(failed.id, 'final.json').status, 'failed');
    assert.deepEqual(sb.runs(), []);
  } finally {
    sb.cleanup();
  }
});


test('non-UTF-8 Git patch is a recorded capture failure before Claude starts', () => {
  const sb = makeSandbox();
  try {
    sb.write('a.txt', Buffer.from([0xe9, 0x0a]));
    sb.git(['add', 'a.txt']);
    const run = reviewRun(sb, ['review', '--json', '--background']);
    const failed = run.json();
    assert.equal(run.status, 1);
    assert.equal(failed.status, 'failed');
    assert.match(failed.reason, /git diff.*UTF-8/i);
    assert.equal(sb.readJob(failed.id, 'final.json').status, 'failed');
    assert.equal(fs.existsSync(sb.jobFile(failed.id, 'review-input.txt')), false);
    assert.deepEqual(sb.runs(), []);
  } finally {
    sb.cleanup();
  }
});

for (const stage of ['streaming', 'published', 'handoff']) {
  test(`maintenance protects a live review capture and handles interruption at ${stage}`, async () => {
    const sb = makeSandbox();
    let run;
    try {
      sb.write('a.txt', 'changed\n');
      sb.git(['add', 'a.txt']);
      const gate = path.join(sb.tmp, 'paused');
      const hook = path.join(sb.tmp, 'pause.cjs');
      fs.writeFileSync(hook, `
const fs = require('node:fs');
const write = fs.writeFileSync;
const open = fs.openSync;
const remove = fs.rmSync;
let material;
function pause() {
  write(process.env.REVIEW_TEST_GATE, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
}
fs.openSync = (file, ...args) => {
  const fd = open(file, ...args);
  if (typeof file === 'string' && file.includes('/review-input.txt.tmp-')) material = fd;
  return fd;
};
fs.writeFileSync = (file, bytes, ...args) => {
  write(file, bytes, ...args);
  if (process.env.REVIEW_TEST_STAGE === 'streaming' && file === material && Buffer.isBuffer(bytes)) pause();
  if (process.env.REVIEW_TEST_STAGE === 'handoff' && typeof file === 'string' && file.endsWith('/request.json')) pause();
};
fs.rmSync = (file, ...args) => {
  remove(file, ...args);
  if (process.env.REVIEW_TEST_STAGE === 'published' && typeof file === 'string' && file.includes('/review-input.txt.tmp-')) pause();
};
`);
      run = sb.start(['review', '--json', '--background'], {
        env: sb.env({ NODE_OPTIONS: '--require=' + hook, REVIEW_TEST_STAGE: stage, REVIEW_TEST_GATE: gate }),
      });
      await waitFor(() => fs.existsSync(gate), { what: 'review paused at ' + stage });
      const [id] = sb.jobIds();
      const directory = store.jobDir(sb.repo, id);
      const published = sb.jobFile(id, store.REVIEW_INPUT_FILE);
      assert.equal(fs.existsSync(sb.jobFile(id, 'job.json')), false);
      assert.equal(fs.existsSync(published), stage !== 'streaming');
      if (stage === 'streaming') {
        const temporary = fs.readdirSync(directory).find((file) => file.startsWith('review-input.txt.tmp-'));
        assert.ok(fs.statSync(path.join(directory, temporary)).size > 0);
      }

      const listing = ['status', '--workspace', '--all', '--json'];
      assert.equal(sb.run(listing).status, 0);
      assert.ok(fs.existsSync(directory), 'listing keeps the capture while its owner is alive');
      assert.equal(run.child.kill('SIGKILL'), true);
      assert.equal((await run.done).signal, 'SIGKILL');
      assert.deepEqual(sb.runs(), []);

      assert.equal(sb.run(['review-estimate', '--json']).status, 0);
      assert.ok(fs.existsSync(directory), 'estimation does not run maintenance');
      assert.equal(sb.run(listing, { env: sb.env({ CC_PLUGIN_TEST_PROBE_EPERM: String(run.child.pid) }) }).status, 0);
      assert.ok(fs.existsSync(directory), 'an inconclusive process probe cannot authorize cleanup');

      if (stage === 'published') {
        assert.equal(sb.run(['rescue', '--json', '--wait', 'next task']).status, 0);
      } else {
        const statuses = await Promise.all([sb.start(listing).done, sb.start(listing).done]);
        assert.ok(statuses.every((status) => status.status === 0));
      }
      assert.equal(fs.existsSync(directory), stage === 'handoff');
    } finally {
      if (run) {
        run.child.kill('SIGKILL');
        await run.done;
      }
      sb.cleanup();
    }
  });
}

test('the companion saves a complete Git patch larger than 64 MiB before launching Claude', () => {
  const sb = makeSandbox();
  try {
    const repetitions = 65;
    const chunk = Buffer.alloc(1024 * 1024, 'x');
    const file = path.join(sb.repo, 'a.txt');
    const fd = fs.openSync(file, 'w');
    try {
      fs.writeFileSync(fd, 'BEGIN-LARGE:');
      for (let i = 0; i < repetitions; i++) fs.writeFileSync(fd, chunk);
      fs.writeFileSync(fd, ':END-LARGE\n');
    } finally {
      fs.closeSync(fd);
    }
    const run = reviewRun(sb, ['review', '--json', '--wait', '--scope', 'working-tree']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const review = run.json();
    assert.equal(review.status, 'completed');
    assert.match(review.text, /coverage unknown/);
    const material = fs.openSync(sb.jobFile(review.id, 'review-input.txt'), 'r');
    try {
      const header = Buffer.alloc(4096);
      const count = fs.readSync(material, header, 0, header.length, 0);
      const start = header.subarray(0, count).indexOf('+BEGIN-LARGE:');
      assert.ok(start >= 0);
      const tail = ':END-LARGE\n\n## Untracked files\n(none)\n';
      const offset = start + '+BEGIN-LARGE:'.length + repetitions * chunk.length;
      assert.equal(fs.fstatSync(material).size, offset + tail.length);
      const end = Buffer.alloc(tail.length);
      assert.equal(fs.readSync(material, end, 0, end.length, offset), tail.length);
      assert.equal(end.toString(), tail);
    } finally {
      fs.closeSync(material);
    }
  } finally {
    sb.cleanup();
  }
});

const FOCUS_FILES = ['invoice.mjs', 'tax.mjs', 'total.mjs', 'currency.mjs', 'receipt.mjs'];
const FIVE_FILE_FOCUS = `First read these five files in full: ${FOCUS_FILES.join(', ')}. Report only findings about those files.`;

for (const [kind, scope, mode, focus] of [
  ['review', 'working-tree', '--wait'],
  ['review', 'branch', '--background'],
  ['adversarial-review', 'branch', '--wait'],
  ['adversarial-review', 'working-tree', '--background'],
  ['adversarial-review', 'working-tree', '--wait', FIVE_FILE_FOCUS],
  ['adversarial-review', 'branch', '--background', FIVE_FILE_FOCUS],
]) {
  test(`fixed input comes first for ${kind} ${scope} ${mode}${focus ? ' with five-file focus' : ''}`, async () => {
    const sb = makeSandbox();
    try {
      const line = 'MATERIAL_BODY_SENTINEL ' + 'x'.repeat(180);
      sb.write('large', (line + '\n').repeat(2000));
      if (scope === 'branch') featureBranch(sb);
      const args = [kind, mode, '--json', '--scope', scope];
      if (focus) args.push('--', focus);
      const run = reviewRun(sb, args);
      assert.equal(run.status, 0, run.stderr + run.stdout);
      const out = run.json();
      await waitFor(() => fs.existsSync(sb.jobFile(out.id, 'final.json')));
      assert.equal(sb.readJob(out.id, 'final.json').status, 'completed');
      const [call] = sb.runs();
      const prompt = promptOf(call);
      const file = sb.jobFile(out.id, 'review-input.txt');
      const pathLine = `Read fixed review material: ${JSON.stringify(file)}`;
      const materialStart = prompt.indexOf(pathLine);
      const sections = kind === 'review'
        ? ['## What to look for', '## Output format']
        : ['<review_method>', '<structured_output_contract>', `User focus: ${focus ?? 'No extra focus provided.'}`];
      assert.ok(materialStart >= 0, 'the prompt names this job’s absolute material path');
      const instructions = prompt.slice(materialStart + pathLine.length);
      assert.match(instructions, /^\nYour first tool call must be Read[^\n]*starting at line 1/);
      assert.match(instructions, /read every line.*segments.*offset.*next unread line.*lines actually returned.*limit/i);
      assert.match(instructions, /Finish reading the fixed material before acting on any user focus or starting supplementary investigation/);
      assert.match(instructions, /do not run supplementary searches or source reads in parallel/);
      assert.match(instructions, /Grep, Glob and directly reading source files cannot substitute for Read/);
      assert.match(instructions, /Before reporting, check which lines you have read and use Read to fill any gaps/);
      assert.match(instructions, kind === 'review'
        ? /Describe any remaining gaps in the review body/
        : /Describe any remaining gaps in the \`summary\` field/);
      for (const section of sections) {
        assert.ok(prompt.indexOf(section) > materialStart, `fixed material must come before ${section}`);
      }
      assert.match(prompt, /entire reply within the review scope, including the summary and explanations/);
      assert.match(prompt, /Do not mention, list or hint at out-of-scope problems/);
      assert.match(prompt, /Use supplementary source only to interpret the captured changes/);
      assert.match(prompt, /If a segment cannot be read, state the gap/);
      assert.doesNotMatch(prompt, /MATERIAL_BODY_SENTINEL|git diff|git status|git log/);
      assert.ok(prompt.length < 12000);
      assert.ok(fs.statSync(file).size > 300000);
    } finally {
      sb.cleanup();
    }
  });
}

test('reported review coverage uses actual successful Read contents, not requests, duplicates or a verdict', async () => {
  const approve = { verdict: 'approve', summary: 'Model says done.', findings: [], next_steps: [] };
  for (const kind of ['review', 'adversarial-review']) {
    const sb = makeSandbox();
    try {
      sb.write('large', 'patch data\n'.repeat(400));
      const args = [kind, '--json', '--scope', 'working-tree'];
      const base = kind === 'review' ? { answer: 'Model says done.' } : { structured: approve };
      const checkIncomplete = (out, gap) => {
        assert.equal(out.status, 'completed');
        assert.match(out.text, /^Target: .*Review incomplete/);
        assert.match(out.text, gap);
        assert.match(out.text, /Model says done\./);
        if (kind !== 'review') assert.deepEqual(out.structured, approve);
      };
      const complete = reviewRun(sb, [...args, '--wait'], {
        ...base, readChunks: [{ offset: 1, limit: 200 }, { offset: 201, limit: 200 }, { offset: 401, limit: 100 }],
      }).json();
      assert.equal(complete.status, 'completed', complete.text);
      assert.doesNotMatch(complete.text, /Review incomplete/);
      const partial = reviewRun(sb, [...args, '--wait'], {
        ...base,
        readChunks: [
          { offset: 1, limit: 200 },
          { offset: 1, limit: 200 },
          { offset: 201, limit: 200, error: true },
          { offset: 401, limit: 9, actual: 2, truncated: true },
          { offset: 201, limit: 200, truncatedResult: true },
        ],
      }).json();
      const missingLines = /review-input\.txt.*201-/;
      const unknown = /coverage unknown for all of review-input\.txt/;
      checkIncomplete(partial, missingLines);
      checkIncomplete(reviewRun(sb, [...args, '--wait'], base).json(), unknown);

      for (const [fake, gap] of [
        [{ ...base, readChunks: [{ offset: 1, limit: 200 }] }, missingLines],
        [base, unknown],
      ]) {
        const started = reviewRun(sb, [...args, '--background'], fake).json();
        await waitFor(() => fs.existsSync(sb.jobFile(started.id, 'final.json')));
        const taken = sb.run(['result', '--json', started.id]).json();
        checkIncomplete(taken, gap);
      }
    } finally {
      sb.cleanup();
    }
  }
});

test('numbered Read text blocks verify all returned segments and reject truncated or mislabeled lines', () => {
  const filePath = '/synthetic/review-input.txt';
  const input = 'one\ntwo\nthree\nfour';
  const read = (startLine, returned, text, { totalLines = 4, readPath = filePath } = {}) => {
    const id = `${readPath}:${startLine}`;
    return [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: readPath } }] } },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] },
        tool_use_result: { type: 'text', file: { filePath: readPath, content: returned, startLine, numLines: 2, totalLines } },
      },
    ];
  };
  const sb = makeSandbox();
  try {
    const file = path.join(sb.tmp, 'material');
    fs.writeFileSync(file, input);
    const fd = fs.openSync(file, 'r');
    try {
      const investigation = FOCUS_FILES.flatMap((name) => read(1, 'source\ntext', '1\tsource\n2\ttext', {
        readPath: path.join('/synthetic', name), totalLines: 2,
      }));
      investigation.push(
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'search', name: 'Grep', input: { path: filePath, pattern: 'one' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'search', content: '1:one' }] } },
      );
      assert.equal(unreadReviewLines(investigation, filePath, fd), null);
      const first = [...investigation, ...read(1, 'one\ntwo', '1\tone\n2\ttwo')];
      assert.deepEqual(unreadReviewLines(first, filePath, fd), ['3-4']);
      const remainder = (text) => unreadReviewLines([...first, ...read(3, 'three\nfour', text)], filePath, fd);
      assert.deepEqual(remainder('3\tthree\n4\tfour'), []);
      assert.deepEqual(remainder('3\tthree'), ['3-4']);
      assert.deepEqual(remainder('2\tthree\n4\tfour'), ['3-4']);

      // The verified window starts after a checkpoint and a line larger than a read chunk.
      fs.writeFileSync(file, 'a\n'.repeat(1024) + 'x'.repeat(140_000) + '\nreviewed\r\nlast');
      const ending = read(1026, 'reviewed\nlast', '1026\treviewed\n1027\tlast', { totalLines: 1027 });
      assert.deepEqual(unreadReviewLines(ending, filePath, fd), ['1-1025']);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    sb.cleanup();
  }
});
