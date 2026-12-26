import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';
import { BlankInstanceFirstSequencer } from '../test-local/sequencer.js';

// The order that makes the blank-instance check run first. Only the sort is
// under test; vitest's own sort is stubbed to keep the input order.
const root = '/pkg';
const spec = (file: string): TestSpecification =>
  ({
    moduleId: join(root, 'test-local', file),
    project: {
      name: 'identity',
      config: { sequence: { groupOrder: 0 }, isolate: true },
    },
  }) as unknown as TestSpecification;

const names = (files: TestSpecification[]): string[] =>
  files.map((file) => file.moduleId.slice(root.length + '/test-local/'.length));

const context = {
  config: { root },
  cache: { getFileTestResults: () => undefined, getFileStats: () => undefined },
} as unknown as Vitest;

describe('the blank-instance sequencer', () => {
  it('puts check.local.test.ts first, whatever order it is given', async () => {
    const sequencer = new BlankInstanceFirstSequencer(context);
    const given = [
      'attach.local.test.ts',
      'proof.local.test.ts',
      'smtp.local.test.ts',
      'check.local.test.ts',
    ];

    const sorted = await sequencer.sort(given.map(spec));

    expect(names(sorted)).toEqual([
      'check.local.test.ts',
      'attach.local.test.ts',
      'proof.local.test.ts',
      'smtp.local.test.ts',
    ]);
  });

  it('keeps the other files in the order vitest gave them', async () => {
    const sequencer = new BlankInstanceFirstSequencer(context);
    const given = [
      'smtp.local.test.ts',
      'attach.local.test.ts',
      'check.local.test.ts',
      'proof.local.test.ts',
    ];

    const sorted = await sequencer.sort(given.map(spec));

    expect(names(sorted)).toEqual([
      'check.local.test.ts',
      'smtp.local.test.ts',
      'attach.local.test.ts',
      'proof.local.test.ts',
    ]);
  });

  it('runs the confirmation log-in right after the check, before the mail-stalling smtp file', async () => {
    const sequencer = new BlankInstanceFirstSequencer(context);
    const given = [
      'smtp.local.test.ts',
      'confirmation.local.test.ts',
      'proof.local.test.ts',
      'check.local.test.ts',
    ];

    const sorted = await sequencer.sort(given.map(spec));

    expect(names(sorted)).toEqual([
      'check.local.test.ts',
      'confirmation.local.test.ts',
      'smtp.local.test.ts',
      'proof.local.test.ts',
    ]);
  });
});
