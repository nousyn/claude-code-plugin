import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs } from '../runtime/lib/args.mjs';

test('parses boolean flags', () => {
  const { flags, positionals } = parseArgs(['--background', '--wait']);
  assert.equal(flags.background, true);
  assert.equal(flags.wait, true);
  assert.deepEqual(positionals, []);
});

test('parses value flags', () => {
  const { flags, positionals } = parseArgs(['--base', 'main', '--model', 'k2'], {
    valueFlags: ['base', 'model'],
  });
  assert.equal(flags.base, 'main');
  assert.equal(flags.model, 'k2');
  assert.deepEqual(positionals, []);
});

test('unknown flags are boolean and do not swallow positionals', () => {
  const { flags, positionals } = parseArgs(['--background', 'fix', 'the', 'bug'], {
    valueFlags: ['base'],
  });
  assert.equal(flags.background, true);
  assert.deepEqual(positionals, ['fix', 'the', 'bug']);
});

test('mixed flags and positionals', () => {
  const { flags, positionals } = parseArgs(['--resume', '--model', 'k2', 'apply', 'the', 'fix'], {
    valueFlags: ['model'],
  });
  assert.equal(flags.resume, true);
  assert.equal(flags.model, 'k2');
  assert.deepEqual(positionals, ['apply', 'the', 'fix']);
});

test('missing value for a value flag throws', () => {
  assert.throws(() => parseArgs(['--base'], { valueFlags: ['base'] }), /requires a value/);
  assert.throws(() => parseArgs(['--base', '--wait'], { valueFlags: ['base'] }), /requires a value/);
});

test('empty argv', () => {
  const { flags, positionals } = parseArgs([]);
  assert.deepEqual({ ...flags }, {});
  assert.deepEqual(positionals, []);
});

test('flagsFirst keeps --tokens in free text as positionals', () => {
  const { flags, positionals } = parseArgs(
    ['--background', 'fix', 'the', '--verbose', 'flag', 'handling'],
    { valueFlags: ['model'], flagsFirst: true },
  );
  assert.deepEqual({ ...flags }, { background: true });
  assert.deepEqual(positionals, ['fix', 'the', '--verbose', 'flag', 'handling']);
});

test('flagsFirst still parses leading value flags', () => {
  const { flags, positionals } = parseArgs(['--model', 'k2', 'apply', '--the-fix'], {
    valueFlags: ['model'],
    flagsFirst: true,
  });
  assert.equal(flags.model, 'k2');
  assert.deepEqual(positionals, ['apply', '--the-fix']);
});

test('flagsFirst treats flags after the first positional as text', () => {
  const { flags, positionals } = parseArgs(['check', 'auth', '--background'], { flagsFirst: true });
  assert.deepEqual({ ...flags }, {});
  assert.deepEqual(positionals, ['check', 'auth', '--background']);
});

test('prototype names are ordinary flags: --__proto__ and --constructor show up and are not swallowed', () => {
  for (const name of ['__proto__', 'constructor', 'toString']) {
    const { flags } = parseArgs([`--${name}`, '--json']);
    assert.deepEqual(Object.keys(flags), [name, 'json']);
  }
});
