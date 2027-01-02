import { describe, expect, it } from 'vitest';
import {
  createTrialsScreen,
  NotConfirmedError,
  NotOwnerError,
  NotStoppableError,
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

const OWNER = { subject: 'u', orgId: OWNER_ORG };

function screenWith(
  trials: readonly RunningTrial[],
  stops: string[],
  approved: readonly string[] = [],
  kept: string[] = []
) {
  return createTrialsScreen(
    OWNER_ORG,
    () => Promise.resolve(trials),
    () => Promise.resolve(new Set(approved)),
    (demoId) => {
      stops.push(demoId);
      return Promise.resolve();
    },
    () => Promise.resolve(new Set(kept)),
    (demoId) => {
      kept.push(demoId);
      return Promise.resolve();
    }
  );
}

describe('the running-trials list', () => {
  it('says so when no trial is running, and offers no stop', async () => {
    const page = await screenWith([], []).pages['/trials']?.(true, OWNER, new URLSearchParams());
    expect(page).toContain('<p>No trials are running.</p>');
    expect(page).not.toContain('Stop trial</button>');
  });

  it('escapes a hostname and an id, and gives each trial its own stop form', async () => {
    const page = await screenWith([HOSTILE], []).pages['/trials']?.(
      true,
      OWNER,
      new URLSearchParams()
    );
    expect(page).not.toContain('<script>');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).toContain(`name="demo_id" value="${DEMO}"`);
    expect(page).toContain('action="/trials/stop/ask"');
    expect(page).not.toContain('action="/trials/stop"');
  });
});

describe('the first press of Stop: records nothing, and asks for confirmation', () => {
  it('redirects to the confirmation page, and records nothing', async () => {
    const stops: string[] = [];
    const path = await screenWith([HOSTILE], stops).actions['/trials/stop/ask']?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(path).toBe(`/trials/stop/confirm?demo_id=${DEMO}`);
    expect(stops).toEqual([]);
  });

  it('the confirmation page names the trial and warns that its content is gone, with a confirm form', async () => {
    const stops: string[] = [];
    const page = await screenWith([HOSTILE], stops).pages['/trials/stop/confirm']?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(page).toContain(DEMO);
    expect(page).toContain('This cannot be undone.');
    expect(page).toContain('action="/trials/stop"');
    expect(page).toContain('name="confirm" value="yes"');
    expect(stops).toEqual([]);
  });

  it('refuses a session outside the owner organisation on the first press, and records nothing', async () => {
    const stops: string[] = [];
    await expect(
      screenWith([HOSTILE], stops).actions['/trials/stop/ask']?.(
        true,
        { subject: 'u', orgId: 'org-tenant' },
        new URLSearchParams({ demo_id: DEMO })
      )
    ).rejects.toBeInstanceOf(NotOwnerError);
    expect(stops).toEqual([]);
  });
});

describe('the stop action', () => {
  it('records the stop for the owner once confirmed, and returns to the list', async () => {
    const stops: string[] = [];
    const path = await screenWith([HOSTILE], stops).actions['/trials/stop']?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO, confirm: 'yes' })
    );
    expect(path).toBe('/trials');
    expect(stops).toEqual([DEMO]);
  });

  it('records nothing for a POST without the confirmation', async () => {
    const stops: string[] = [];
    await expect(
      screenWith([HOSTILE], stops).actions['/trials/stop']?.(
        true,
        OWNER,
        new URLSearchParams({ demo_id: DEMO })
      )
    ).rejects.toBeInstanceOf(NotConfirmedError);
    expect(stops).toEqual([]);
  });

  it('refuses a confirmed stop of a trial with a move approval, and records nothing', async () => {
    const stops: string[] = [];
    await expect(
      screenWith([HOSTILE], stops, [DEMO]).actions['/trials/stop']?.(
        true,
        OWNER,
        new URLSearchParams({ demo_id: DEMO, confirm: 'yes' })
      )
    ).rejects.toBeInstanceOf(NotStoppableError);
    expect(stops).toEqual([]);
  });

  it('refuses the first press for a trial with a move approval, and records nothing', async () => {
    const stops: string[] = [];
    await expect(
      screenWith([HOSTILE], stops, [DEMO]).actions['/trials/stop/ask']?.(
        true,
        OWNER,
        new URLSearchParams({ demo_id: DEMO })
      )
    ).rejects.toBeInstanceOf(NotStoppableError);
    expect(stops).toEqual([]);
  });

  it('shows a trial with a move approval as not stoppable, with no stop form', async () => {
    const page = await screenWith([HOSTILE], [], [DEMO]).pages['/trials']?.(
      true,
      OWNER,
      new URLSearchParams()
    );
    expect(page).toContain('Upgrading, cannot be stopped');
    expect(page).not.toContain('action="/trials/stop/ask"');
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
      OWNER,
      new URLSearchParams({ demo_id: "x' OR 1=1", confirm: 'yes' })
    );
    expect(stops).toEqual([]);
  });
});

describe('giving a trial no end date', () => {
  const confirmed = new URLSearchParams({ demo_id: DEMO, confirm: 'yes' });

  it('offers it beside Stop, asks first, and records it only once confirmed', async () => {
    const kept: string[] = [];
    const screen = screenWith([HOSTILE], [], [], kept);
    const list = await screen.pages['/trials']?.(true, OWNER, new URLSearchParams());
    expect(list).toContain('action="/trials/keep/ask"');
    const path = await screen.actions['/trials/keep/ask']?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(path).toBe(`/trials/keep/confirm?demo_id=${DEMO}`);
    const page = await screen.pages['/trials/keep/confirm']?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(page).toContain('action="/trials/keep"');
    expect(kept).toEqual([]);
    expect(await screen.actions['/trials/keep']?.(true, OWNER, confirmed)).toBe('/trials');
    expect(kept).toEqual([DEMO]);
  });

  it('then shows no end date and no second offer, and still offers Stop', async () => {
    const page = await screenWith([HOSTILE], [], [], [DEMO]).pages['/trials']?.(
      true,
      OWNER,
      new URLSearchParams()
    );
    expect(page).toContain('No end date');
    expect(page).not.toContain('2026-01-08');
    expect(page).not.toContain('action="/trials/keep/ask"');
    expect(page).toContain('action="/trials/stop/ask"');
  });

  it('refuses a session outside the owner organisation on every step, and records nothing', async () => {
    const kept: string[] = [];
    const screen = screenWith([HOSTILE], [], [], kept);
    const tenant = { subject: 'u', orgId: 'org-tenant' };
    for (const path of ['/trials/keep/ask', '/trials/keep']) {
      await expect(screen.actions[path]?.(true, tenant, confirmed)).rejects.toBeInstanceOf(
        NotOwnerError
      );
    }
    await expect(
      screen.pages['/trials/keep/confirm']?.(true, tenant, confirmed)
    ).rejects.toBeInstanceOf(NotOwnerError);
    expect(kept).toEqual([]);
  });

  it('records nothing without the confirmation, or for a trial that cannot be stopped', async () => {
    const kept: string[] = [];
    await expect(
      screenWith([HOSTILE], [], [], kept).actions['/trials/keep']?.(
        true,
        OWNER,
        new URLSearchParams({ demo_id: DEMO })
      )
    ).rejects.toBeInstanceOf(NotConfirmedError);
    await expect(
      screenWith([HOSTILE], [], [DEMO], kept).actions['/trials/keep']?.(true, OWNER, confirmed)
    ).rejects.toBeInstanceOf(NotStoppableError);
    expect(kept).toEqual([]);
  });
});
