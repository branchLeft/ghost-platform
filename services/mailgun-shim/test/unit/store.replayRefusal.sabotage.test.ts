/**
 * Sabotage proof for the replay refusal in `enqueueBatch`: a second accept of
 * the same newsletter to the same recipient is refused because the earlier copy
 * is found by the status lookup (`REPLAY_REFUSING_STATUSES`).
 *
 * The scenario is one helper (test/helpers/replayScenario.ts), also run by the
 * named test in store.replayedBatch.test.ts. This file runs it on a copy of the
 * real `src/store.ts` with that one lookup changed to find nothing, and expects
 * the helper's assertion to fail there. The copy is written under test/ so its
 * bare imports resolve; the folder is git-ignored and removed after the run.
 */
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import * as real from '../../src/store.js';
import { assertReplayRefused } from '../helpers/replayScenario.js';

type StoreModule = typeof real;

const here = dirname(fileURLToPath(import.meta.url)); // services/mailgun-shim/test/unit
const srcDir = join(here, '..', '..', 'src');
// One level under test/, so the copy resolves the package's node_modules and "../../src/".
const tmpDir = join(here, '..', '.sabotage-tmp');

// The status check: the lookup for an earlier copy in the same transaction.
const STATUS_CHECK = 'inArray(queueRecipients.status, REPLAY_REFUSING_STATUSES)';
// The same place, with a status list that matches no row, so no copy is ever found.
const NO_EARLIER_COPY =
  'inArray(queueRecipients.status, REPLAY_REFUSING_STATUSES.filter(() => false))';

/** A copy of the real store.ts with only the status check replaced, loaded as its own module. */
async function storeWithoutStatusCheck(): Promise<StoreModule> {
  const original = readFileSync(join(srcDir, 'store.ts'), 'utf-8');
  const found = original.split(STATUS_CHECK).length - 1;
  if (found !== 1) {
    throw new Error(
      `replay-refusal sabotage: expected "${STATUS_CHECK}" exactly once in src/store.ts, found ${found}. ` +
        'The refusal moved or changed: update this sabotage to the new text.'
    );
  }
  const mutated = original
    .replace(STATUS_CHECK, NO_EARLIER_COPY)
    .replace(/from '\.\//g, "from '../../src/");
  mkdirSync(tmpDir, { recursive: true });
  const outPath = join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2)}-store.ts`);
  writeFileSync(outPath, mutated);
  try {
    return (await import(/* @vite-ignore */ outPath)) as StoreModule;
  } finally {
    rmSync(outPath, { force: true });
  }
}

afterAll(() => {
  // Removes the temporary folder only if it is empty: never a recursive removal.
  try {
    rmdirSync(tmpDir);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
  }
});

describe('sabotage: the replay refusal is the status check in enqueueBatch', () => {
  it('the shared replay scenario passes on the real store', () => {
    const store = real.createSqliteStore(':memory:');
    try {
      assertReplayRefused(store);
    } finally {
      store.close();
    }
  });

  it('with the status check replaced, the same scenario fails: the refusal test would be red', async () => {
    const mutant = await storeWithoutStatusCheck();
    const store = mutant.createSqliteStore(':memory:');
    try {
      expect(() => assertReplayRefused(store)).toThrow(/to deeply equal/);
    } finally {
      store.close();
    }
  });
});
