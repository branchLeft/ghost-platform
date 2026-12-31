import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dayText, machineTime } from '../src/console/dayText.js';
import { createHoldsScreen, HOLDS_PATH } from '../src/console/holdsScreen.js';
import { namesHtml } from '../src/console/requestsScreen.js';
import {
  createTrialsScreen,
  stateWords,
  TRIAL_STATE_CODES,
  TRIALS_PATH,
  type RunningTrial,
} from '../src/console/trialsScreen.js';
import type { Signed } from '../src/shell/app.js';

const STYLESHEET = fileURLToPath(new URL('../static/shell.css', import.meta.url));
const DEMO_STATES_SOURCE = fileURLToPath(new URL('../../data/src/demoStates.ts', import.meta.url));
const OWNER: Signed = { subject: 'owner', orgId: 'owner-org' };
const DEMO = '11111111-2222-4333-8444-555555555555';

function trialsPage(trials: readonly RunningTrial[]): Promise<string> {
  const screen = createTrialsScreen(
    'owner-org',
    async () => trials,
    async () => new Set<string>(),
    async () => undefined,
    async () => new Set<string>(),
    async () => undefined
  );
  const page = screen.pages[TRIALS_PATH];
  if (page === undefined) throw new Error('no trials page');
  return page(true, OWNER, new URLSearchParams());
}

describe('a date in the console is read as a day, never a machine timestamp', () => {
  it('formats a moment as a day in words', () => {
    expect(dayText(new Date('2026-12-31T12:00:00Z'))).toBe('31 Dec 2026');
    expect(dayText('2026-03-05T09:30:00Z')).toBe('5 Mar 2026');
  });

  it('shows nothing rather than a raw value for an unreadable date', () => {
    expect(dayText('not a date')).toBe('');
    expect(machineTime('not a date')).toBe('');
  });

  it('keeps the machine time only in the datetime attribute of the element', async () => {
    const html = await trialsPage([
      {
        demoId: DEMO,
        state: 'LIVE',
        hostname: 'a.example',
        leaseEndsAt: new Date('2026-12-31T12:00:00Z'),
      },
    ]);
    expect(html).toContain('datetime="2026-12-31T12:00:00.000Z">31 Dec 2026</time>');
    expect(html).not.toMatch(/>2026-12-31T/);
  });

  it('shows the asked day on Upgrade requests', async () => {
    const screen = createHoldsScreen(
      {
        openHolds: async () => [
          {
            customer: 'Example Ltd',
            slot: 3,
            askedAt: new Date('2026-12-20T08:00:00Z'),
          } as never,
        ],
      },
      () => new Date('2026-12-23T08:00:00Z')
    );
    const html = await screen.pages[HOLDS_PATH]!(true, OWNER, new URLSearchParams());
    expect(html).toContain('>20 Dec 2026</time>');
    // The machine time lives only in the datetime attribute, never in the visible text.
    expect(html.replace(/datetime="[^"]*"/g, '')).not.toMatch(/2026-12-20T/);
  });
});

describe('a trial state is shown as its words, never its code', () => {
  it('names each state with its owner-approved placeholder', () => {
    expect(stateWords('LIVE')).toBe('DEMO_STATE_LIVE');
    expect(stateWords('EXTENDED')).toBe('DEMO_STATE_EXTENDED');
  });

  it('shows the unknown-state placeholder for a code that is not a state', () => {
    expect(stateWords('SOMETHING_NEW')).toBe('TRIAL_STATE_UNKNOWN');
  });

  it('lists exactly the states the service can return', () => {
    const source = readFileSync(DEMO_STATES_SOURCE, 'utf8');
    const listed = [...source.matchAll(/^\s*'([A-Z]+)',$/gm)].map((m) => m[1]);
    const states = listed.slice(0, TRIAL_STATE_CODES.length);
    expect([...TRIAL_STATE_CODES]).toEqual(states);
  });

  it('prints the placeholder in the trial row, not the bare code', async () => {
    const html = await trialsPage([
      { demoId: DEMO, state: 'LIVE', hostname: null, leaseEndsAt: null },
    ]);
    expect(html).toContain('<td>DEMO_STATE_LIVE</td>');
    expect(html).not.toContain('<td>LIVE</td>');
  });
});

describe('the days waiting read as a number and then its word', () => {
  it('prints the number before the placeholder', async () => {
    const screen = createHoldsScreen(
      { openHolds: async () => [{ customer: null, slot: null, askedAt: new Date(0) } as never] },
      () => new Date(3 * 24 * 60 * 60 * 1000)
    );
    const html = await screen.pages[HOLDS_PATH]!(true, OWNER, new URLSearchParams());
    expect(html).toContain('<td>3 HOLDS_OPEN_FOR_DAYS</td>');
  });
});

describe('the names cell keeps publication, site, address and tenant on lines of their own', () => {
  it('separates the four lines', () => {
    const html = namesHtml('tenant-1', { siteName: 'Site', publicationName: 'Pub' });
    expect(html.split('<br>')).toHaveLength(4);
    expect(html).toMatch(/^<span>REQUEST_PUBLICATION_NAME Pub<\/span><br>/);
  });
});

describe('wide lists in the console', () => {
  const css = readFileSync(STYLESHEET, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it('scroll sideways on a small screen instead of squeezing their columns', () => {
    expect(css).toMatch(/table\s*\{[^}]*display:\s*block;[^}]*overflow-x:\s*auto;/);
  });

  it('keep each heading and cell on one line', () => {
    expect(css).toMatch(/th\s*\{[^}]*white-space:\s*nowrap;/);
    expect(css).toMatch(
      /table > thead > tr > th,\s*table > tbody > tr > td\s*\{\s*white-space:\s*nowrap;/
    );
  });
});
