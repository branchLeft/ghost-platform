import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOT = fileURLToPath(new URL('../src/', import.meta.url));

/** A module a test breaks on purpose: its file, and the `src` folder its relative imports point back into. */
export interface Target {
  readonly file: string;
  readonly folder: string;
}

export const MAILER: Target = {
  file: fileURLToPath(new URL('../src/tenant/supportSmtpMailer.ts', import.meta.url)),
  folder: 'tenant',
};

export const CONSOLE: Target = {
  file: fileURLToPath(new URL('../src/console/app.ts', import.meta.url)),
  folder: 'console',
};

export const REQUESTS: Target = {
  file: fileURLToPath(new URL('../src/console/requestsScreen.ts', import.meta.url)),
  folder: 'console',
};

export const DEPARTURES: Target = {
  file: fileURLToPath(new URL('../src/console/departuresScreen.ts', import.meta.url)),
  folder: 'console',
};

export const TRIALS: Target = {
  file: fileURLToPath(new URL('../src/console/trialsScreen.ts', import.meta.url)),
  folder: 'console',
};

export const TICKETS: Target = {
  file: fileURLToPath(new URL('../src/console/ticketsScreen.ts', import.meta.url)),
  folder: 'console',
};

export const DOCUMENTS: Target = {
  file: fileURLToPath(new URL('../src/console/documentsScreen.ts', import.meta.url)),
  folder: 'console',
};

export const BILLING: Target = {
  file: fileURLToPath(new URL('../src/console/billingScreen.ts', import.meta.url)),
  folder: 'console',
};

export const POOL: Target = {
  file: fileURLToPath(new URL('../src/shell/pool.ts', import.meta.url)),
  folder: 'shell',
};

/**
 * Where mutants are written: under portal/apps, so a bare `nodemailer` import
 * resolves up to portal/apps/node_modules, and outside `src/**`, so coverage
 * never counts them. Ignored by git and deleted after the run.
 */
export const MUTANT_DIR = fileURLToPath(new URL('./.mutants/', import.meta.url));

/** The provisioner module of the data package, for a sabotage of its stop lock. */
export const PROVISIONER_SOURCE = fileURLToPath(
  new URL('../../data/src/provisioner/index.ts', import.meta.url)
);

/** Mutant copies of data-package modules: under portal/data, so its bare imports resolve from its own node_modules. */
const DATA_MUTANT_DIR = fileURLToPath(new URL('../../data/test/.mutants/', import.meta.url));

export function clearMutants(): void {
  rmSync(MUTANT_DIR, { recursive: true, force: true });
  rmSync(DATA_MUTANT_DIR, { recursive: true, force: true });
}

/**
 * The data-package twin of `importSabotaged`: loads a copy of `file` with one exact
 * piece of text replaced. Relative imports become absolute paths to the original
 * folder, so the copy resolves exactly what the real module resolves. Same
 * exactly-once rule as `importSabotaged`.
 */
export async function importSabotagedData<T>(
  name: string,
  file: string,
  target: string,
  replacement: string
): Promise<T> {
  const original = readFileSync(file, 'utf8');
  const folder = dirname(file);
  const pointed = original.replace(
    /from '(\.[^']*)'/g,
    (_match, spec: string) => `from '${resolve(folder, spec)}'`
  );
  const occurrences = pointed.split(target).length - 1;
  if (occurrences !== 1) {
    throw new Error(`sabotage target must occur exactly once, found ${occurrences}`);
  }
  mkdirSync(DATA_MUTANT_DIR, { recursive: true });
  const mutantFile = `${DATA_MUTANT_DIR}${name}.ts`;
  writeFileSync(
    mutantFile,
    pointed.replace(target, () => replacement)
  );
  return (await import(/* @vite-ignore */ mutantFile)) as T;
}

/**
 * Loads a copy of a real module with one exact piece of text replaced. The
 * target must occur exactly once, so a mutation that changes nothing, or
 * something else, throws instead of passing quietly. `where` is the module:
 * a `Target`, or its path under `src/` (e.g. `shell/clientLimit.ts`); the SMTP
 * mailer when omitted. The copy's relative imports are pointed back at the
 * module's own directory under `src/`, and `../` ones at `src/`, before the target is looked
 * for, so a target or a replacement may name one of them: `../../src/<directory>/<file>`
 * for a real module, or `./<name>.js` for another mutant written by an earlier
 * call.
 */
export async function importSabotaged<T>(
  name: string,
  target: string,
  replacement: string,
  where: string | Target = MAILER
): Promise<T> {
  const source: Target =
    typeof where === 'string' ? { file: `${SOURCE_ROOT}${where}`, folder: dirname(where) } : where;
  const original = readFileSync(source.file, 'utf8');
  // A sibling folder (`../shell/html.js`) points back into `src/` the same way.
  const pointed = original
    .replace(/from '\.\.\/([^']+)'/g, (_match, file: string) => `from '../../src/${file}'`)
    .replace(
      /from '\.\/([^']+)'/g,
      (_match, file: string) => `from '../../src/${source.folder}/${file}'`
    );
  const occurrences = pointed.split(target).length - 1;
  if (occurrences !== 1) {
    throw new Error(`sabotage target must occur exactly once, found ${occurrences}`);
  }
  const mutated = pointed.replace(target, () => replacement);
  mkdirSync(MUTANT_DIR, { recursive: true });
  const file = `${MUTANT_DIR}${name}.ts`;
  writeFileSync(file, mutated);
  return (await import(/* @vite-ignore */ file)) as T;
}

export const SETTINGS: Target = {
  file: fileURLToPath(new URL('../src/console/settingsScreen.ts', import.meta.url)),
  folder: 'console',
};
