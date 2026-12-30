import { InvalidSafetyReportError, type SafetyReportInput } from 'ghost-platform-portal-data/owner';
import { describe, expect, it } from 'vitest';
import {
  createSafetyScreen,
  RECORD_PATH,
  REFUSED_ITEM_PATH,
  REFUSED_OUTCOME_PATH,
  REFUSED_SITE_PATH,
  REFUSED_TIME_PATH,
  SAFETY_PATH,
  SAVED_PATH,
} from '../src/console/safetyScreen.js';
import { OWNER_ORG } from './idp.js';

const OWNER = { subject: 'owner-1', orgId: OWNER_ORG };
const NOW = new Date('2026-12-30T12:00:00Z');

interface Stub {
  readonly writes: SafetyReportInput[];
  readonly faults: string[];
  readonly db: { recordSafetyReport: (input: SafetyReportInput) => Promise<void> };
}

function stub(refusal?: Error): Stub {
  const writes: SafetyReportInput[] = [];
  return {
    writes,
    faults: [],
    db: {
      recordSafetyReport: (input) => {
        writes.push(input);
        return refusal === undefined ? Promise.resolve() : Promise.reject(refusal);
      },
    },
  };
}

const GOOD = {
  site_label: 'site-alpha',
  item_number: '7',
  outcome: 'reported',
  report_made_at: '2026-12-20T09:30',
};

async function act(
  s: Stub,
  fields: Record<string, string>,
  identity: { subject: string; orgId: string } = OWNER
): Promise<string> {
  const screen = createSafetyScreen(
    s.db,
    OWNER_ORG,
    (line) => s.faults.push(line),
    () => NOW
  );
  const action = screen.actions[RECORD_PATH];
  if (action === undefined) throw new Error(`no action at ${RECORD_PATH}`);
  return action(true, identity, new URLSearchParams(fields));
}

describe('the safety screen form', () => {
  it('says it records a report already made, and makes none', async () => {
    const screen = createSafetyScreen(stub().db, OWNER_ORG);
    const html = await screen.pages[SAFETY_PATH]?.(true, OWNER);
    expect(html).toContain('SAFETY_RECORDS_ONLY');
    expect(html).toContain(`action="${RECORD_PATH}"`);
  });
});

describe('recording a report', () => {
  it('writes one row per item, the time read as UTC', async () => {
    const s = stub();
    expect(await act(s, GOOD)).toBe(SAVED_PATH);
    expect(s.writes).toEqual([
      {
        siteLabel: 'site-alpha',
        itemNumber: 7,
        outcome: 'reported',
        reportMadeAt: new Date('2026-12-20T09:30:00.000Z'),
      },
    ]);
  });

  it('accepts the test outcome', async () => {
    const s = stub();
    expect(await act(s, { ...GOOD, outcome: 'test' })).toBe(SAVED_PATH);
    expect(s.writes[0]?.outcome).toBe('test');
  });

  it('refuses a session that is not the owner organisation', async () => {
    const s = stub();
    await expect(act(s, GOOD, { subject: 'x', orgId: 'other-org' })).rejects.toThrow('not-owner');
    expect(s.writes).toEqual([]);
  });
});

describe('refusals before any write', () => {
  it.each([
    ['an empty site', { site_label: '' }, REFUSED_SITE_PATH],
    ['a site too long', { site_label: 'x'.repeat(65) }, REFUSED_SITE_PATH],
    ['an item of zero', { item_number: '0' }, REFUSED_ITEM_PATH],
    ['an item with a letter', { item_number: '7a' }, REFUSED_ITEM_PATH],
    ['an item with a sign', { item_number: '-3' }, REFUSED_ITEM_PATH],
    ['an item beyond the integer range', { item_number: '2147483648' }, REFUSED_ITEM_PATH],
    ['a withdrawn outcome', { outcome: 'withdrawn' }, REFUSED_OUTCOME_PATH],
    ['a time that is not a time', { report_made_at: '2026-02-31T10:00' }, REFUSED_TIME_PATH],
    ['a time with a zone', { report_made_at: '2026-12-20T09:30Z' }, REFUSED_TIME_PATH],
    ['a time in the future', { report_made_at: '2026-12-31T09:30' }, REFUSED_TIME_PATH],
  ])('refuses %s', async (_name, change, page) => {
    const s = stub();
    expect(await act(s, { ...GOOD, ...change })).toBe(page);
    expect(s.writes).toEqual([]);
  });
});

describe('the data layer refuses', () => {
  it('names the refused field as a page, and writes nothing more', async () => {
    const s = stub(new InvalidSafetyReportError('outcome'));
    expect(await act(s, GOOD)).toBe(REFUSED_OUTCOME_PATH);
    expect(s.faults).toEqual([]);
  });

  it('logs a fault by name and rethrows anything that is not the owner\u2019s to see', async () => {
    const s = stub(new Error('connection lost'));
    await expect(act(s, GOOD)).rejects.toThrow('connection lost');
    expect(s.faults).toEqual(['SafetyFault: a safety record was refused by the database']);
  });
});
