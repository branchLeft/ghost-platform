/**
 * The command line of the site importer: which mode a call asks for, its `--name value` pairs, and
 * the settle time. Pure, so the entry point can stay a bootstrap.
 */

/** The mode a call asks for: the host's verbs are flags, and a call with none is the import. */
export const MODES = {
  '--reset': 'reset',
  '--site-state': 'state',
  '--site-private': 'private',
} as const;

export type Mode = 'import' | (typeof MODES)[keyof typeof MODES];

export const USAGE =
  'usage: [--reset --promotion ID | --site-state | --site-private] | --site-url --media-base --demo-address --bundle --marker --reader ADDRESS --provisioned-staff LOGINS (env BRANCHLEFT_READER_STAYS=true|false) [--promotion ID] [--settle-seconds]';

/** The owner's recorded ruling on the reader: `true` keeps it as a member, `false` leaves it out. */
export function readerStays(): boolean {
  const value = process.env.BRANCHLEFT_READER_STAYS ?? '';
  if (value !== 'true' && value !== 'false') throw new Error('the reader ruling is not recorded');
  return value === 'true';
}

export function modeOf(argv: readonly string[]): { mode: Mode; rest: readonly string[] } {
  const first = argv[0] as keyof typeof MODES | undefined;
  return first !== undefined && first in MODES
    ? { mode: MODES[first], rest: argv.slice(1) }
    : { mode: 'import', rest: argv };
}

/** Parses `--name value` pairs; anything else is a usage error. */
export function args(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!name?.startsWith('--') || value === undefined) {
      throw new Error(USAGE);
    }
    out.set(name.slice(2), value);
  }
  return out;
}

export function need(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined || value === '') throw new Error(`missing --${name}`);
  return value;
}

/** The time Ghost's background imports are given: 15 minutes unless the caller names fewer seconds. */
export function settleOf(seconds: string | undefined): {
  settle?: { timeoutMs: number; intervalMs: number };
} {
  if (seconds === undefined) return {};
  const n = Number(seconds);
  if (!Number.isInteger(n) || n < 1) throw new Error('--settle-seconds is not a whole number');
  return { settle: { timeoutMs: n * 1000, intervalMs: 1000 } };
}
