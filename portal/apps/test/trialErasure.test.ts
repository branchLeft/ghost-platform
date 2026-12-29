import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { eraseEndedTrials } from '../src/console/trialErasure.js';

// Which records go is the database's, held in portal/data's trialErasure.test.ts. This side owes
// a run on a timer, counts in the log, and no word of an error but its name.

const linesOf = async (run: () => Promise<{ erased: number; heldBack: number }>) => {
  const lines: string[] = [];
  await eraseEndedTrials({ eraseEndedTrials: run }, (line) => lines.push(line));
  return lines;
};

it('logs the counts of a run that did something, and nothing otherwise', async () => {
  expect(await linesOf(() => Promise.resolve({ erased: 2, heldBack: 1 }))).toEqual([
    'TrialErasure erased 2, held back 1',
  ]);
  expect(await linesOf(() => Promise.resolve({ erased: 0, heldBack: 0 }))).toEqual([]);
});

it('logs an error by its name alone, and does not throw', async () => {
  const failure = new RangeError('holds visitor@example.test');
  expect(await linesOf(() => Promise.reject(failure))).toEqual(['TrialErasure RangeError']);
});

it('is started by the console at start and every 15 minutes, with or without the approval API', () => {
  const main = readFileSync(new URL('../src/console/main.ts', import.meta.url), 'utf8');
  const [always = ''] = main.split('if (config.provisioning !== undefined) {');
  expect(always).toContain('TRIAL_ERASURE_INTERVAL_MS = 15 * 60_000;');
  expect(always).toContain('\neraseTrials();\n');
  expect(always).toContain('\nsetInterval(eraseTrials, TRIAL_ERASURE_INTERVAL_MS).unref();\n');
});
