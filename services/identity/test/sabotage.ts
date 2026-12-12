import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Each rule the attach command keeps is proven twice: the scenario runs against
// the source as committed (the rule holds) and against a copy of the source with
// that one protection cut out (the harm happens). The copy is made once per cut
// and a cut that matches nothing, or more than one place, throws, so a sabotage
// cannot turn into a no-op when the source moves.

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const ROOT = fileURLToPath(new URL('./.sabotage/', import.meta.url));
let counter = 0;
const made: string[] = [];

export interface Cut {
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

export async function withCuts<T>(cuts: readonly Cut[], entry: string): Promise<T> {
  counter += 1;
  const dir = join(ROOT, `${process.pid}-${counter}`);
  mkdirSync(dir, { recursive: true });
  made.push(dir);
  for (const name of readdirSync(SRC)) cpSync(join(SRC, name), join(dir, name));
  for (const cut of cuts) {
    const path = join(dir, cut.file);
    const text = readFileSync(path, 'utf8');
    if (text.split(cut.from).length !== 2) {
      throw new Error(
        `the cut must match exactly one place in ${cut.file}: ${cut.from.slice(0, 60)}`
      );
    }
    writeFileSync(
      path,
      text.replace(cut.from, () => cut.to)
    );
  }
  // The copy shares the real error classes, so a failure the stand-in raises is
  // recognised by the copy as it is by the original.
  for (const file of ['attach.ts']) {
    const path = join(dir, file);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        "from './management.js'",
        `from '${join(SRC, 'management.js')}'`
      )
    );
  }
  return (await import(/* @vite-ignore */ join(dir, entry))) as T;
}

export function removeSabotageCopies(): void {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  try {
    // Another test file may still be using its own copies: only an empty folder goes.
    rmdirSync(ROOT);
  } catch {
    // Not empty, or already gone.
  }
}
