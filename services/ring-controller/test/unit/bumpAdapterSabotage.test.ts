/**
 * Sabotage pairs for the bump adapter. Each breaks one real line of
 * `src/bumpAdapter.ts` or `src/drainRevert.ts` in a throwaway copy, asserts the
 * property FAILS on that copy, then asserts it HOLDS on the real module.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createApplyLock } from '../../src/applyLock.js';
import { BumpStateMachine, type BumpState } from '../../src/bumpStateMachine.js';
import * as adapter from '../../src/bumpAdapter.js';
import type { Colour, ColourHost, SwitchPlan } from '../../src/colourSwitch.js';
import type { DrainFlag } from '../../src/drainRevert.js';
import type { TenantDumpResult } from '../../src/verifiedBackup.js';
import { FakeColourHost, type FakeOptions } from './helpers/fakeColourHost.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

type Compose = typeof adapter.composeBumpDependencies;

afterAll(() => {
  cleanupSabotageTmp();
});

const TENANT = 'tenant-a';
const PLAN: SwitchPlan = { from: 'a', to: 'b', image: 'new-image', restoreImage: 'old-image' };

function goodDump(): TenantDumpResult {
  return {
    tenant: TENANT,
    ok: true,
    exitCode: 0,
    floorTablesSeen: ['posts'],
    missingFloorTables: [],
    copiesWritten: ['copy-1'],
    error: null,
  };
}

interface Outcome {
  state: BumpState;
  applied: boolean;
  pages: number;
  drainValue: boolean;
  drainWrites: number;
}

/** Runs one bump through whichever copy of the adapter is given. */
async function run(
  compose: Compose,
  scenario: { dump: () => Promise<TenantDumpResult>; drainWrite?: 'throw'; host?: FakeOptions }
): Promise<Outcome> {
  const host = new FakeColourHost(['a'], scenario.host ?? {});
  let applied = false;
  let drainValue = false;
  let drainWrites = 0;
  const drain: DrainFlag = {
    read: async () => drainValue,
    write: async (drained: boolean) => {
      drainWrites += 1;
      if (scenario.drainWrite === 'throw') throw new Error('flag store refused');
      drainValue = drained;
    },
  };
  // The switch sets the flag while it runs, as the real one does.
  const wrappedHost: ColourHost = {
    prepare: async (colour: Colour, image: string) => {
      applied = true;
      drainValue = true;
      return host.prepare(colour, image);
    },
    runningColours: () => host.runningColours(),
    stop: (colour: Colour) => host.stop(colour),
    start: (colour: Colour, image: string) => host.start(colour, image),
  };
  let pages = 0;
  const ok = { ok: true };
  const deps = compose(TENANT, PLAN, {
    host: wrappedHost,
    page: async () => {
      pages += 1;
    },
    takeDump: scenario.dump,
    drain,
    verify: async () => ok,
    awaitApplySettled: async () => ok,
  });
  const machine = new BumpStateMachine(deps, createApplyLock(), { bumpId: 'bump-1' });
  const state = await machine.run();
  return { state, applied, pages, drainValue, drainWrites };
}

/**
 * A pair: `broken` must hold on the copy where `mutations` break the real
 * lines (the copy's own composer and its own drain wrapper), and `held` must
 * hold on the real module.
 */
async function expectPair(
  mutations: Mutation[],
  scenario: Parameters<typeof run>[1],
  broken: (o: Outcome) => boolean,
  held: (o: Outcome) => boolean
): Promise<void> {
  const copy = await importSabotaged<Pick<typeof adapter, 'composeBumpDependencies'>>(
    'bumpAdapter.ts',
    mutations
  );
  expect(broken(await run(copy.composeBumpDependencies, scenario))).toBe(true);
  expect(held(await run(adapter.composeBumpDependencies, scenario))).toBe(true);
}

const floorMissing = async (): Promise<TenantDumpResult> => ({
  ...goodDump(),
  missingFloorTables: ['posts'],
});

describe('no verified dump, no switch -- sabotage pair', () => {
  it('backing the bump with an unchecked dump lets a failed dump start the switch', async () => {
    await expectPair(
      [
        {
          file: 'bumpAdapter.ts',
          find: 'backup: createVerifiedBackup(tenantId, ports.takeDump),',
          replace: 'backup: async () => ({ ok: true }),',
        },
      ],
      { dump: floorMissing },
      (o) => o.applied === true,
      (o) => o.state === 'backup-failed' && o.applied === false
    );
  });
});

describe('a failed switch puts the drain flag back -- sabotage pairs', () => {
  const brokenStart: FakeOptions = { brokenStart: ['b'] };
  const dump = async () => goodDump();

  it('a failed switch that never puts the flag back leaves the tenant drained', async () => {
    await expectPair(
      [
        {
          file: 'drainRevert.ts',
          find: '      await flag.write(prior);',
          replace: '      void prior;',
        },
      ],
      { dump, host: brokenStart },
      (o) => o.drainValue === true,
      (o) => o.drainValue === false && o.state === 'reverted'
    );
  });

  it('a failure to put the flag back is swallowed, so the bump reports success', async () => {
    await expectPair(
      [
        {
          file: 'drainRevert.ts',
          find: '      putBackFailed = messageOf(error);',
          replace: '      void error;',
        },
      ],
      { dump, host: brokenStart, drainWrite: 'throw' },
      (o) => o.state === 'reverted',
      (o) => o.state === 'failed-unsafe' && o.pages === 1
    );
  });

  it('putting the flag back on a successful switch would undo the switch', async () => {
    await expectPair(
      [
        {
          file: 'drainRevert.ts',
          find: '    if (result.ok) return result;',
          replace: '    if (result.ok) {\n      await flag.write(prior);\n      return result;\n    }',
        },
      ],
      { dump },
      (o) => o.drainWrites > 0 && o.drainValue === false,
      (o) => o.state === 'done' && o.drainWrites === 0 && o.drainValue === true
    );
  });
});
