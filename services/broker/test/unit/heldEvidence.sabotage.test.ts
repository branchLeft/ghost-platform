/**
 * The refusal of a confirmed-detached slot is proven by sabotage: the real
 * `resetRefusal` refuses it, and the real source with that refusal removed
 * would let the slot be reset.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type * as StateStore from '../../src/stateStore.js';
import * as real from '../../src/stateStore.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const STEP = "if (state.evidence === 'detached') {";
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
