import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantLimits } from 'ghost-platform-portal-data/owner';
import { createSettingsScreen, LIMITS_PATH } from '../src/console/settingsScreen.js';
import { OWNER_ORG } from './idp.js';
import { FakeSettingsStore } from './ownerSettingsRig.js';
import { clearMutants, importSabotaged, SETTINGS } from './sourceSabotage.js';

interface SettingsModule {
  readonly createSettingsScreen: typeof createSettingsScreen;
}

const REAL_A = '11111111-1111-4111-8111-111111111111';
const IDENTITY = { subject: 'owner-subject', orgId: OWNER_ORG };

beforeAll(clearMutants);
afterAll(clearMutants);

/** Makes one limits change through the screen and reports whether the row and its history moved. */
async function change(
  make: typeof createSettingsScreen
): Promise<{ readonly rowChanged: boolean; readonly historyRows: number }> {
  const store = new FakeSettingsStore([REAL_A]);
  const screen = make(store.db(), OWNER_ORG);
  const action = screen.actions[LIMITS_PATH];
  if (action === undefined) throw new Error('no limits action');
  const before: TenantLimits = { storageMb: 100, monthlyMail: 10, memoryMb: 256 };
  const form = new URLSearchParams({ tenant_id: REAL_A, storage_mb: '200' });
  await action(true, IDENTITY, form);
  const after = store.tenants.get(REAL_A);
  return {
    rowChanged: after?.limits.storageMb !== before.storageMb,
    historyRows: after?.history.length ?? 0,
  };
}

describe('sabotage: a limits change that skips the history write is caught', () => {
  it('RED: a screen whose change path writes the row without history fails the history check; GREEN: the real screen records it', async () => {
    const broken = await importSabotaged<SettingsModule>(
      'settings-limits-skips-history',
      'await db.setLimits(',
      'await db.setLimitsUnrecorded(',
      SETTINGS
    );
    expect(await change(broken.createSettingsScreen)).toEqual({
      rowChanged: true,
      historyRows: 0,
    });

    expect(await change(createSettingsScreen)).toEqual({ rowChanged: true, historyRows: 1 });
  });
});
