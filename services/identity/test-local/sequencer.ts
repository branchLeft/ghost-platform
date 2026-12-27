import { basename } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// The one file that needs an instance nobody has set up. Every other file here
// reconciles the same instance in its own setup, so it must run after this one.
const BLANK_INSTANCE_FILE = 'check.local.test.ts';

// The confirmation log-in reads the sign-in service's mail. smtp.local.test.ts
// leaves a stalled connection open to the mail sink, which holds that service's
// mail queue, so the confirmation file runs straight after the check, before it.
const MAIL_FIRST_FILE = 'confirmation.local.test.ts';

/** The blank-instance check first, then the confirmation log-in; the other files keep the order vitest gave them. */
export function blankInstanceFirst<T extends { moduleId: string }>(files: readonly T[]): T[] {
  const rank = (file: T): number => {
    const name = basename(file.moduleId);
    if (name === BLANK_INSTANCE_FILE) return 0;
    return name === MAIL_FIRST_FILE ? 1 : 2;
  };
  // Array sort is stable, so files of equal rank keep the order they came in.
  return [...files].sort((a, b) => rank(a) - rank(b));
}

/** Runs the files in `blankInstanceFirst` order. vitest runs them one at a time here. */
export class BlankInstanceFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return blankInstanceFirst(await super.sort(files));
  }
}
