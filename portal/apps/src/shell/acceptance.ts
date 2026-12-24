import { ConfigError, requireEnv, type FileReader } from './config.js';

/** The two variables that name one acceptance rule: who, and (for `listed`) the file of addresses. */
export interface AcceptanceNames {
  readonly who: string;
  readonly listFile: string;
}

/**
 * Whose address may take part, from one variable: nobody when it is not set or
 * empty; `listed` for exactly the addresses in the file that `names.listFile`
 * names, one on each line; `everyone` for anybody. Any other value stops the
 * caller at start, with an error that names the variable and never its value.
 * The list is a file because it holds people's addresses.
 */
export function parseAcceptance(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader,
  names: AcceptanceNames
): (address: string) => boolean {
  const who = env[names.who] ?? '';
  if (who === '') return () => false;
  if (who === 'everyone') return () => true;
  if (who !== 'listed') {
    throw new ConfigError(`${names.who} must be empty, 'listed' or 'everyone'`);
  }
  const lines = read(requireEnv(env, names.listFile)).split('\n');
  // A blank line is no address: left out, so an empty list accepts nobody.
  const listed = new Set(
    lines.map((line) => line.trim().toLowerCase()).filter((line) => line !== '')
  );
  return (address) => listed.has(address);
}
