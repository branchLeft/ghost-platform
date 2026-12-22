/**
 * The two halves of "a slot with held evidence is never reset" are proven by
 * sabotage: the refusal itself, and the carry-forward that keeps the mark the
 * refusal reads. Each mutates the real source and shows the reset allowed.
 */
import { rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { makeTempDir } from '../../src/atomicFile.js';
import type * as StateStore from '../../src/stateStore.js';
import * as real from '../../src/stateStore.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const STEP = "if (state.evidence === 'detached') {";
const CARRY = 'existing.evidence === undefined';
const SLOT = '0' as SlotName;

describe('sabotage: a confirmed detach holds the slot, which is never reset', () => {
  it('the real resetRefusal refuses a slot whose evidence is detached', () => {
    expect(real.resetRefusal({ phase: 'error', evidence: 'detached' }, SLOT)).toBeDefined();
  });

  it('with the detached refusal removed, the reset is allowed: the refusal test would be red', async () => {
    const mutant = await importSabotaged<typeof StateStore>('stateStore.ts', (source) => {
      if (!source.includes(STEP)) throw new Error('sabotage target not found: update it');
      return source.replace(STEP, 'if (false) {');
    });
    expect(mutant.resetRefusal({ phase: 'error', evidence: 'detached' }, SLOT)).toBeUndefined();
  });
});

describe('sabotage: a later write carries a confirmed detach forward', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir('broker-evidence-sabotage-');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function refusalAfterLaterWrite(store: typeof StateStore): Promise<string | undefined> {
    await store.releaseHeldEvidence(dir, SLOT, { phase: 'error' });
    await store.writeSlotState(dir, SLOT, { phase: 'free' });
    return store.resetRefusal(await store.readSlotState(dir, SLOT), SLOT);
  }

  it('the real writeSlotState keeps the mark, so the reset is still refused', async () => {
    expect(await refusalAfterLaterWrite(real)).toBeDefined();
  });

  it('with only unconfirmed marks carried, the mark is lost and the reset is allowed', async () => {
    const mutant = await importSabotaged<typeof StateStore>('stateStore.ts', (source) => {
      if (!source.includes(CARRY)) throw new Error('sabotage target not found: update it');
      return source.replace(CARRY, '!holdsUnconfirmedEvidence(existing.evidence)');
    });
    expect(await refusalAfterLaterWrite(mutant)).toBeUndefined();
  });
});
