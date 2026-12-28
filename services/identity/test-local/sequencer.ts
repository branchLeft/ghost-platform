import { basename } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// The one file that needs an instance nobody has set up. Every other file here
// reconciles the same instance in its own setup, so it must run after this one.
const BLANK_INSTANCE_FILE = 'check.local.test.ts';

/** The blank-instance check first; the other files keep the order vitest gave them. */
export function blankInstanceFirst<T extends { moduleId: string }>(files: readonly T[]): T[] {
  const isCheck = (file: T): boolean => basename(file.moduleId) === BLANK_INSTANCE_FILE;
  return [...files.filter(isCheck), ...files.filter((file) => !isCheck(file))];
}

/** Runs the files in `blankInstanceFirst` order. vitest runs them one at a time here. */
export class BlankInstanceFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return blankInstanceFirst(await super.sort(files));
  }
}
