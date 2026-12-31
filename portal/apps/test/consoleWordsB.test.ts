import { describe, expect, it } from 'vitest';
import type { OpenHold } from 'ghost-platform-portal-data/owner';
import { createHoldsScreen, HOLDS_PATH } from '../src/console/holdsScreen.js';
import {
  createTrialsScreen,
  TRIALS_PATH,
  TRIAL_KEEP_CONFIRM_PATH,
  TRIAL_STOP_CONFIRM_PATH,
  type RunningTrial,
} from '../src/console/trialsScreen.js';
import { renderPage } from '../src/shell/html.js';
import { OWNER_ORG } from './idp.js';

// Page B: the owner console's wording, as the owner approved it on 31 Dec 2026 (workspace#3806,
// the twelve cards answered on the plan page). Each expectation is the approved text verbatim.
// The owner's note on the console's look: a dark theme, black, with a neon-green reverse pilcrow
// and ADMIN CONSOLE in monospace at the top, and no switch.

const OWNER = { subject: 'owner', orgId: OWNER_ORG };
const DEMO = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2027-01-10T00:00:00Z');

const TRIAL: RunningTrial = {
  demoId: DEMO,
  state: 'LIVE',
  hostname: 'press.example.invalid',
  leaseEndsAt: new Date(Date.UTC(2027, 1, 1)),
};

function trialsWith(
  trials: readonly RunningTrial[],
  options: { moved?: string[]; kept?: string[] } = {}
) {
  return createTrialsScreen(
    OWNER_ORG,
    () => Promise.resolve(trials),
    () => Promise.resolve(new Set(options.moved ?? [])),
    () => Promise.resolve(),
    () => Promise.resolve(new Set(options.kept ?? [])),
    () => Promise.resolve()
  );
}

async function trialsPage(
  trials: readonly RunningTrial[],
  options: { moved?: string[]; kept?: string[] } = {}
): Promise<string> {
  const page = trialsWith(trials, options).pages[TRIALS_PATH];
  if (page === undefined) throw new Error('the trials page is not registered');
  return page(true, OWNER, new URLSearchParams());
}

describe('page B: the Trials screen', () => {
  it('says the heading and, when none is running, that none are', async () => {
    const page = await trialsPage([]);
    expect(page).toContain('<h1>Running trials.</h1>');
    expect(page).toContain('<p>No trials are running.</p>');
    expect(page).not.toContain('<table');
  });

  it('gives the consequence line under the heading and the four column names', async () => {
    const page = await trialsPage([TRIAL]);
    expect(page).toContain(
      '<p>Stopping a trial deletes its site and everything on it. You are asked to confirm first.</p>'
    );
    expect(page).toContain(
      '<th>Reference</th><th>Address</th><th>Status</th><th>Ends</th>'
    );
  });

  it('keeps the column names from wrapping', async () => {
    const page = await trialsPage([TRIAL]);
    expect(page).toContain('<table class="keep-heads">');
  });

  it('shows the approved words for a missing or fixed value in a row', async () => {
    const noAddress = await trialsPage([{ ...TRIAL, hostname: null, leaseEndsAt: null }]);
    expect(noAddress).toContain('<em>None yet</em>');
    expect(noAddress).toContain('<em>None recorded</em>');
    const kept = await trialsPage([TRIAL], { kept: [DEMO] });
    expect(kept).toContain('<em>No end date</em>');
    const moved = await trialsPage([TRIAL], { moved: [DEMO] });
    expect(moved).toContain('<em>Upgrading, cannot be stopped</em>');
  });

  it('labels the row buttons "Stop trial" and "Remove end date"', async () => {
    const page = await trialsPage([TRIAL]);
    expect(page).toContain('<button type="submit">Stop trial</button>');
    expect(page).toContain('<button type="submit">Remove end date</button>');
  });

  it('confirms a stop with the approved heading, label, warning, button and back link', async () => {
    const page = await trialsWith([TRIAL]).pages[TRIAL_STOP_CONFIRM_PATH]?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(page).toContain('<h1>Stop this trial?</h1>');
    expect(page).toContain(`<p>Trial: <code>${DEMO}</code></p>`);
    expect(page).toContain(
      '<p>Its site and everything on it will be deleted, and its address will stop working. This cannot be undone.</p>'
    );
    expect(page).toContain('<button type="submit">Yes, stop this trial</button>');
    expect(page).toContain('Back to trials</a>');
  });

  it('confirms removing an end date with the approved heading, warning and button', async () => {
    const page = await trialsWith([TRIAL]).pages[TRIAL_KEEP_CONFIRM_PATH]?.(
      true,
      OWNER,
      new URLSearchParams({ demo_id: DEMO })
    );
    expect(page).toContain('<h1>Remove the end date?</h1>');
    expect(page).toContain(`<p>Trial: <code>${DEMO}</code></p>`);
    expect(page).toContain(
      '<p>This trial will run until you stop it. You cannot put the end date back.</p>'
    );
    expect(page).toContain('<button type="submit">Yes, remove the end date</button>');
    expect(page).toContain('Back to trials</a>');
  });
});

const alpha: OpenHold = {
  holdId: '11111111-1111-4111-8111-111111111111',
  demoId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
  customer: 'held-alpha',
  slot: 3,
  askedAt: new Date('2027-01-01T00:00:00Z'),
};

async function holdsPage(holds: readonly OpenHold[]): Promise<string> {
  const screen = createHoldsScreen({ openHolds: async () => [...holds] }, () => NOW);
  const page = screen.pages[HOLDS_PATH];
  if (page === undefined) throw new Error('the holds page is not registered');
  return page(true, OWNER as never, new URLSearchParams());
}

describe('page B: the Upgrade requests screen', () => {
  it('says the heading and that none are open', async () => {
    const page = await holdsPage([]);
    expect(page).toContain('<h1>Upgrade requests.</h1>');
    expect(page).toContain('<p>No upgrade requests are open.</p>');
  });

  it('gives the reading line above the list, the four column names and the counts', async () => {
    const page = await holdsPage([alpha, { ...alpha, customer: null, slot: null }]);
    expect(page).toContain(
      '<p>This list is for reading. You approve requests on Approvals.</p>'
    );
    expect(page).toContain(
      '<th>Publication</th><th>Trial place</th><th>Asked</th><th>Waiting</th>'
    );
    expect(page).toContain('<td>No name</td><td>None</td>');
    expect(page).toContain('<td>Days: 9</td>');
  });
});

describe('page B: the owner console theme', () => {
  const base = { title: 'Owner console', nav: [], signOutLabel: 'Log out', body: '<p>x</p>' };

  it('renders black, with the dark attribute, and the ADMIN CONSOLE mark in the header', () => {
    const html = renderPage({
      ...base,
      theme: 'dark',
      brand: { mark: '⁋', text: 'ADMIN CONSOLE' },
    });
    expect(html).toContain('<html lang="en" data-theme="dark">');
    expect(html).toContain(
      '<strong class="admin-brand"><span class="mark">⁋</span> ADMIN CONSOLE</strong>'
    );
    expect(html).toContain('<button type="submit">Log out</button>');
  });

  it('has no theme switch, and the client portal stays light with no brand', () => {
    const html = renderPage(base);
    expect(html).toContain('<html lang="en">');
    expect(html).not.toContain('data-theme');
    expect(html).not.toContain('admin-brand');
    expect(html).not.toContain('name="theme"');
  });
});
