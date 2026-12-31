import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { clearMutants, importSabotaged, TRIALS } from './sourceSabotage.js';
import { OWNER_ORG } from './idp.js';
import { createTrialsScreen } from '../src/console/trialsScreen.js';

interface TrialsModule {
  readonly createTrialsScreen: typeof createTrialsScreen;
}

const DEMO = '44444444-4444-4444-8444-444444444444';
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(clearMutants);

/** A tenant organisation's session tries to stop a trial through the action. */
async function tryStopping(
  make: typeof createTrialsScreen
): Promise<{ readonly stopped: number; readonly outcome: string }> {
  const stops: string[] = [];
  const screen = make(
    OWNER_ORG,
    () => Promise.resolve([]),
    () => Promise.resolve(new Set<string>()),
    (demoId) => {
      stops.push(demoId);
      return Promise.resolve();
    },
    () => Promise.resolve(new Set<string>()),
    () => Promise.resolve()
  );
  let outcome: string;
  try {
    outcome =
      (await screen.actions['/trials/stop']?.(
        true,
        { subject: 'u', orgId: 'org-tenant' },
        new URLSearchParams({ demo_id: DEMO, confirm: 'yes' })
      )) ?? 'none';
  } catch (error) {
    outcome = error instanceof Error ? error.name : 'threw';
  }
  return { stopped: stops.length, outcome };
}

describe('sabotage: the Stop action checks the organisation itself', () => {
  it('RED: without the check a tenant organisation session stops a trial, GREEN: the real action refuses and records nothing', async () => {
    const broken = await importSabotaged<TrialsModule>(
      'trials-no-owner-check',
      'if (identity.orgId !== ownerOrgId) throw new NotOwnerError();',
      '',
      TRIALS
    );
    expect(await tryStopping(broken.createTrialsScreen)).toEqual({
      stopped: 1,
      outcome: '/trials',
    });
    expect(await tryStopping(createTrialsScreen)).toEqual({ stopped: 0, outcome: 'NotOwnerError' });
  });
});

/** A stop posted by the owner with the given fields, against the screen given; the outcome is what it returned or threw. */
async function postStop(
  make: typeof createTrialsScreen,
  fields: URLSearchParams,
  approved: readonly string[] = []
): Promise<{ readonly stopped: number; readonly outcome: string }> {
  const stops: string[] = [];
  const screen = make(
    OWNER_ORG,
    () => Promise.resolve([]),
    () => Promise.resolve(new Set(approved)),
    (demoId) => {
      stops.push(demoId);
      return Promise.resolve();
    },
    () => Promise.resolve(new Set<string>()),
    () => Promise.resolve()
  );
  let outcome: string;
  try {
    outcome =
      (await screen.actions['/trials/stop']?.(true, { subject: 'u', orgId: OWNER_ORG }, fields)) ??
      'none';
  } catch (error) {
    outcome = error instanceof Error ? error.name : 'threw';
  }
  return { stopped: stops.length, outcome };
}

describe('sabotage: a stop is recorded only once the owner confirms it', () => {
  it('RED: without the confirmation check a POST with no confirmation records a stop, GREEN: the real action records nothing', async () => {
    const broken = await importSabotaged<TrialsModule>(
      'trials-no-confirm-check',
      "if (form.get('confirm') !== 'yes') throw new NotConfirmedError();",
      '',
      TRIALS
    );
    const unconfirmed: Record<string, string>[] = [
      { demo_id: DEMO },
      { demo_id: DEMO, confirm: 'no' },
    ];
    for (const fields of unconfirmed) {
      expect(await postStop(broken.createTrialsScreen, new URLSearchParams(fields))).toEqual({
        stopped: 1,
        outcome: '/trials',
      });
      expect(await postStop(createTrialsScreen, new URLSearchParams(fields))).toEqual({
        stopped: 0,
        outcome: 'NotConfirmedError',
      });
    }
  });
});

describe('sabotage: a trial with a move approval is never stopped', () => {
  it('RED: without the refusal a confirmed stop of an approved trial records a stop, GREEN: the real action refuses it', async () => {
    const broken = await importSabotaged<TrialsModule>(
      'trials-no-approval-refusal',
      '    if (!(await stoppable(demoId))) throw new NotStoppableError();\n    await requestStop(demoId);',
      '    await requestStop(demoId);',
      TRIALS
    );
    const fields = new URLSearchParams({ demo_id: DEMO, confirm: 'yes' });
    expect(await postStop(broken.createTrialsScreen, fields, [DEMO])).toEqual({
      stopped: 1,
      outcome: '/trials',
    });
    expect(await postStop(createTrialsScreen, fields, [DEMO])).toEqual({
      stopped: 0,
      outcome: 'NotStoppableError',
    });
    expect(await postStop(createTrialsScreen, fields)).toEqual({ stopped: 1, outcome: '/trials' });
  });
});

/** One action of the no-end-date pair posted as `orgId`; counts what was written. */
async function postKeep(
  make: typeof createTrialsScreen,
  orgId: string,
  fields: Record<string, string>
): Promise<{ readonly kept: number; readonly outcome: string }> {
  const kept: string[] = [];
  const screen = make(
    OWNER_ORG,
    () => Promise.resolve([]),
    () => Promise.resolve(new Set<string>()),
    () => Promise.resolve(),
    () => Promise.resolve(new Set<string>()),
    (demoId) => {
      kept.push(demoId);
      return Promise.resolve();
    }
  );
  let outcome: string;
  try {
    outcome =
      (await screen.actions['/trials/keep']?.(
        true,
        { subject: 'u', orgId },
        new URLSearchParams(fields)
      )) ?? 'none';
  } catch (error) {
    outcome = error instanceof Error ? error.name : 'threw';
  }
  return { kept: kept.length, outcome };
}

describe('sabotage: only the owner gives a trial no end date', () => {
  it('RED: without the check a tenant organisation session gives one, GREEN: the real action refuses and records nothing', async () => {
    const broken = await importSabotaged<TrialsModule>(
      'trials-keep-no-owner-check',
      'if (identity.orgId !== ownerOrgId) throw new NotOwnerError();',
      '',
      TRIALS
    );
    const fields = { demo_id: DEMO, confirm: 'yes' };
    expect(await postKeep(broken.createTrialsScreen, 'org-tenant', fields)).toEqual({
      kept: 1,
      outcome: '/trials',
    });
    expect(await postKeep(createTrialsScreen, 'org-tenant', fields)).toEqual({
      kept: 0,
      outcome: 'NotOwnerError',
    });
  });
});
