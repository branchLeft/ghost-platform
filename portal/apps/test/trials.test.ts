import { describe, expect, it } from 'vitest';
import {
  createTrialsScreen,
  NotOwnerError,
  type RunningTrial,
} from '../src/console/trialsScreen.js';
import { OWNER_ORG } from './idp.js';

const DEMO = '44444444-4444-4444-8444-444444444444';
const HOSTILE: RunningTrial = {
  demoId: DEMO,
  state: 'LIVE',
  hostname: '<script>alert(1)</script>',
  leaseEndsAt: new Date(Date.UTC(2026, 0, 8)),
};

function screenWith(trials: readonly RunningTrial[], stops: string[]) {
  return createTrialsScreen(
    OWNER_ORG,
    () => Promise.resolve(trials),
    (demoId) => {
      stops.push(demoId);
      return Promise.resolve();
    }
  );
}

describe('the running-trials list', () => {
  it('says so when no trial is running, and offers no stop', async () => {
    const page = await screenWith([], []).pages['/trials']?.(true, {
      subject: 'u',
      orgId: OWNER_ORG,
    });
    expect(page).toContain('TRIALS_NONE_RUNNING');
    expect(page).not.toContain('TRIAL_STOP<');
  });

  it('escapes a hostname and an id, and gives each trial its own stop form', async () => {
    const page = await screenWith([HOSTILE], []).pages['/trials']?.(true, {
      subject: 'u',
      orgId: OWNER_ORG,
    });
    expect(page).not.toContain('<script>');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).toContain(`name="demo_id" value="${DEMO}"`);
    expect(page).toContain('action="/trials/stop"');
  });
});

describe('the stop action', () => {
  it('records the stop for the owner, and returns to the list', async () => {
    const stops: string[] = [];
    const path = await screenWith([HOSTILE], stops).actions['/trials/stop']?.(
      true,
      { subject: 'u', orgId: OWNER_ORG },
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(path).toBe('/trials');
    expect(stops).toEqual([DEMO]);
  });

  it('refuses a session outside the owner organisation, and records nothing', async () => {
    const stops: string[] = [];
    const action = screenWith([HOSTILE], stops).actions['/trials/stop'];
    await expect(
      action?.(true, { subject: 'u', orgId: 'org-tenant' }, new URLSearchParams({ demo_id: DEMO }))
    ).rejects.toBeInstanceOf(NotOwnerError);
    expect(stops).toEqual([]);
  });

  it('records nothing for a value that is not an id', async () => {
    const stops: string[] = [];
    await screenWith([HOSTILE], stops).actions['/trials/stop']?.(
      true,
      { subject: 'u', orgId: OWNER_ORG },
      new URLSearchParams({ demo_id: "x' OR 1=1" })
    );
    expect(stops).toEqual([]);
  });
});
