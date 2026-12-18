// Minimal argument parser, no dependencies.
//
// parseArgs(['--base', 'main', '--background', 'fix', 'this'], { valueFlags: ['base'] })
//   -> { flags: { base: 'main', background: true }, positionals: ['fix', 'this'] }
//
// Flags listed in valueFlags consume the next token as their value; every other
// --flag is boolean. Anything not starting with '--' is a positional.
//
// With flagsFirst: true, parsing switches to positional-only mode at the first
// non-flag token — free-text commands (rescue, adversarial-review) use this so
// that text like "fix the --verbose flag" keeps its '--verbose' intact instead
// of being swallowed as a boolean flag.
//
// flagsFirst commands may also list their knownFlags (value flags included): the first unknown
// --token is where the free text starts, so `--dry-run --write is not working` is all text. A bare `--`
// ends the options explicitly; everything after it is text.
export function parseArgs(argv, { valueFlags = [], flagsFirst = false, knownFlags = null } = {}) {
  const flags = Object.create(null); // `--__proto__` and `--constructor` are ordinary names, never prototype access
  const positionals = [];
  const known = knownFlags && new Set([...knownFlags, ...valueFlags]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (flagsFirst && positionals.length === 0 && arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    // `--scope=branch` is not an accepted form: reading it as free text (or as an unknown flag) would silently
    // ignore the option, so it is an error whenever the part before `=` is an option of this command.
    const eq = arg.indexOf('=');
    if (eq > 2 && arg.startsWith('--') && !(flagsFirst && positionals.length > 0)) {
      const name = arg.slice(2, eq);
      if (valueFlags.includes(name) || known?.has(name)) throw new Error(`Write \`--${name} <value>\` with a space; \`${arg}\` is not accepted.`);
    }
    if (arg.startsWith('--') && !(flagsFirst && positionals.length > 0) && !(flagsFirst && known && !known.has(arg.slice(2)))) {
      const name = arg.slice(2);
      if (valueFlags.includes(name)) {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          throw new Error(`Flag --${name} requires a value`);
        }
        flags[name] = value;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}
