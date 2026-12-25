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
    (demoId) => {
      stops.push(demoId);
      return Promise.resolve();
    }
  );
  let outcome: string;
  try {
    outcome =
      (await screen.actions['/trials/stop']?.(
        true,
        { subject: 'u', orgId: 'org-tenant' },
        new URLSearchParams({ demo_id: DEMO })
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
