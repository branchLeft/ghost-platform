import { describe, expect, it } from 'vitest';
import {
  checkGate,
  gateFromArgv,
  readMembers,
  identityFromEnv,
  type Knex,
} from '../../src/containerExport/program.js';

// The in-container program, reached without a database or a container: the gate and identity checks
// refuse by name before any read, and readMembers is driven by a stub that answers each table.

const RECIPIENT = `age1${'q'.repeat(58)}`;
const IDENTITY = { slug: 'demo-3' };
const GOOD_GATE = {
  slug: 'demo-3',
  demoId: 'demo-uuid-3',
  promotionId: 'promo-1',
  attemptId: 'attempt-0001',
  recipient: RECIPIENT,
};

function refusedWith(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return 'did not refuse';
}

describe('the container refuses an unusable gate by name, before reading anything', () => {
  it('refuses a gate that is not an object: a string, null, or a list', () => {
    for (const value of ['demo-3', null, ['demo-3']]) {
      expect(refusedWith(() => checkGate(value, IDENTITY))).toBe('refused: bad-gate');
    }
  });

  it('refuses a gate with a missing or an extra field', () => {
    const { recipient: _r, ...missing } = GOOD_GATE;
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, extra: 'x' }, IDENTITY))).toBe(
      'refused: bad-gate'
    );
    expect(refusedWith(() => checkGate(missing, IDENTITY))).toBe('refused: bad-gate');
  });

  it('refuses a field that is not a string, and a blank one', () => {
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, demoId: 7 }, IDENTITY))).toBe(
      'refused: bad-gate-field'
    );
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, promotionId: '   ' }, IDENTITY))).toBe(
      'refused: blank-gate-field'
    );
  });

  it('refuses a malformed slug, malformed ids, or a malformed recipient', () => {
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, slug: 'demo-100' }, IDENTITY))).toBe(
      'refused: bad-gate-field'
    );
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, attemptId: 'a b' }, IDENTITY))).toBe(
      'refused: bad-gate-field'
    );
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, recipient: 'age1short' }, IDENTITY))).toBe(
      'refused: bad-gate-field'
    );
  });

  it('refuses a gate for another demo than this container, and accepts its own', () => {
    expect(refusedWith(() => checkGate({ ...GOOD_GATE, slug: 'demo-4' }, IDENTITY))).toBe(
      'refused: bad-gate-field'.replace('bad-gate-field', 'foreign-demo')
    );
    expect(checkGate(GOOD_GATE, IDENTITY)).toEqual(GOOD_GATE);
  });

  it('refuses a missing gate argument, and one that is not base64 JSON', () => {
    expect(refusedWith(() => gateFromArgv(['--container-export']))).toBe('refused: no-gate');
    expect(refusedWith(() => gateFromArgv(['--gate', '%%%not-base64%%%']))).toBe(
      'refused: bad-gate'
    );
  });

  it('reads a gate that is base64 JSON on the command line', () => {
    const encoded = Buffer.from(JSON.stringify(GOOD_GATE), 'utf8').toString('base64');
    expect(gateFromArgv(['--container-export', '--gate', encoded])).toEqual(GOOD_GATE);
  });

  it('refuses a container with no slug in its environment', () => {
    expect(refusedWith(() => identityFromEnv({ BRANCHLEFT_DEMO_SLUG: '  ' }))).toBe(
      'refused: no-container-identity'
    );
    expect(identityFromEnv({ BRANCHLEFT_DEMO_SLUG: 'demo-3' })).toEqual({ slug: 'demo-3' });
  });
});

/**
 * A stub of the one Knex call shape readMembers makes: a table name gives a chain of where, count,
 * select and join, and awaiting the chain gives that table's rows. Unknown tables give no rows.
 */
function stubKnex(rowsByTable: Record<string, readonly unknown[]>): Knex {
  const chain = (rows: readonly unknown[]): unknown => {
    const link: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    for (const method of ['where', 'whereNot', 'count', 'select', 'join']) {
      link[method] = () => chain(rows);
    }
    return link;
  };
  return ((table: string) => chain(rowsByTable[table] ?? [])) as unknown as Knex;
}

const MEMBER = {
  id: 'm1',
  email: 'reader@example.test',
  name: 'Reader',
  note: null,
  status: 'free',
  email_disabled: 0,
  created_at: '2026-01-01T00:00:00Z',
};

describe('the members read refuses what a demo cannot carry, and counts what it carries', () => {
  it('refuses a redeemed gift, custom field values, and a Stripe customer, each by name', async () => {
    await expect(readMembers(stubKnex({ gifts: [{ count: 1 }] }))).rejects.toThrow(
      'refused: redeemed-gifts-not-carried'
    );
    await expect(
      readMembers(stubKnex({ members_metafield_values: [{ count: '2' }] }))
    ).rejects.toThrow('refused: custom-fields-not-carried');
    await expect(
      readMembers(stubKnex({ members_stripe_customers: [{ count: 1 }] }))
    ).rejects.toThrow('refused: stripe-not-possible-on-demo');
  });

  it('carries every member, with its labels and tiers; a suppressed member is on no newsletter', async () => {
    const knex = stubKnex({
      gifts: [{ count: 0 }],
      members_metafield_values: [{ count: 0 }],
      members_stripe_customers: [{ count: 0 }],
      members: [
        { ...MEMBER, count: 2 },
        { ...MEMBER, id: 'm2', email_disabled: 1 },
      ],
      members_newsletters: [
        { member_id: 'm1', newsletter_id: 'n1' },
        { member_id: 'm2', newsletter_id: 'n1' },
      ],
      'members_labels as ml': [{ member_id: 'm1', name: 'vip' }],
      'members_products as mp': [{ member_id: 'm1', slug: 'paid', name: 'Paid' }],
    });
    const { rows, total } = await readMembers(knex);
    expect(total).toBe(2);
    const [first, second] = rows;
    expect(first).toMatchObject({
      id: 'm1',
      subscribed: true,
      newsletters: ['n1'],
      suppressed: false,
      labels: ['vip'],
      tiers: [{ member_id: 'm1', slug: 'paid', name: 'Paid' }],
      stripe_customer_id: null,
    });
    expect(second).toMatchObject({
      id: 'm2',
      subscribed: false,
      newsletters: [],
      suppressed: true,
      labels: [],
      tiers: [],
    });
  });
});
