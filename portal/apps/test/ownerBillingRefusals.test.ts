import {
  InvalidBillingReferenceError,
  InvalidPaymentStateError,
  TenantNotBillableError,
  TenantNotRegisteredError,
  type BillingView,
} from 'ghost-platform-portal-data/owner';
import { describe, expect, it } from 'vitest';
import {
  BillingError,
  createBillingScreen,
  NOT_REGISTERED_PATH,
  REFERENCE_PATH,
  referenceIsAcceptable,
  REFUSED_REFERENCE_PATH,
  REFUSED_STATE_PATH,
  REFUSED_TENANT_PATH,
  SAVED_PATH,
  STATE_PATH,
} from '../src/console/billingScreen.js';
import { OWNER_ORG } from './idp.js';
import type { BillingDb } from './ownerBillingRig.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = { subject: 'owner-1', orgId: OWNER_ORG };

const view = (billingReference: string | null): BillingView => ({
  tenantId: TENANT,
  billingReference,
  paymentState: 'unpaid',
  stateChangedAt: new Date('2026-12-01T00:00:00Z'),
});

interface Stub {
  readonly db: BillingDb;
  /** Every write the screen asked for, as `[method, tenant, value]`. */
  readonly writes: [string, string, string | null][];
  readonly faults: string[];
}

/** A data layer that records each write, then answers it with `refusal` when one is given. */
function stub(refusal?: Error): Stub {
  const writes: [string, string, string | null][] = [];
  const answer = (): Promise<BillingView> =>
    refusal === undefined ? Promise.resolve(view(null)) : Promise.reject(refusal);
  return {
    writes,
    faults: [],
    db: {
      setBillingReference: (tenantId, reference) => {
        writes.push(['reference', tenantId, reference]);
        return answer();
      },
      setPaymentState: (tenantId, state) => {
        writes.push(['state', tenantId, state]);
        return answer();
      },
      listOverdue: () => Promise.resolve([]),
      listBilling: () => Promise.resolve([]),
    },
  };
}

const form = (fields: Record<string, string>): URLSearchParams => new URLSearchParams(fields);

async function act(
  s: Stub,
  path: string,
  fields: Record<string, string>,
  identity: { subject: string; orgId: string } = OWNER
): Promise<string> {
  const screen = createBillingScreen(s.db, OWNER_ORG, (line) => s.faults.push(line));
  const action = screen.actions[path];
  if (action === undefined) throw new Error(`no action at ${path}`);
  return action(true, identity, form(fields));
}

describe('the billing reference form', () => {
  it('clears a reference when the owner submits an empty one: the data layer is given null, not an empty string', async () => {
    const s = stub();
    expect(referenceIsAcceptable('')).toBe(true);
    expect(await act(s, REFERENCE_PATH, { tenant_id: TENANT, reference: '' })).toBe(SAVED_PATH);
    expect(s.writes).toEqual([['reference', TENANT, null]]);
  });

  it('reads a form with no reference field as a clear, and one with no tenant as a refused tenant', async () => {
    const s = stub();
    expect(await act(s, REFERENCE_PATH, { tenant_id: TENANT })).toBe(SAVED_PATH);
    expect(await act(s, REFERENCE_PATH, { reference: 'INV-1' })).toBe(REFUSED_TENANT_PATH);
    expect(s.writes).toEqual([['reference', TENANT, null]]);
  });

  it('refuses a tenant id that is not a UUID before the data layer is asked', async () => {
    const s = stub();
    for (const tenant of ['not-a-uuid', '', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', `${TENANT} `]) {
      expect(await act(s, REFERENCE_PATH, { tenant_id: tenant, reference: 'INV-1' })).toBe(
        REFUSED_TENANT_PATH
      );
    }
    expect(s.writes).toEqual([]);
  });

  it('stores an acceptable reference exactly as given, at the longest length and not one over', async () => {
    const s = stub();
    const longest = `A${'b'.repeat(63)}`;
    expect(referenceIsAcceptable(longest)).toBe(true);
    expect(referenceIsAcceptable(`${longest}c`)).toBe(false);
    expect(await act(s, REFERENCE_PATH, { tenant_id: TENANT, reference: longest })).toBe(
      SAVED_PATH
    );
    expect(await act(s, REFERENCE_PATH, { tenant_id: TENANT, reference: `${longest}c` })).toBe(
      REFUSED_REFERENCE_PATH
    );
    expect(s.writes).toEqual([['reference', TENANT, longest]]);
  });

  it('refuses a session that is not the owner organisation, and writes nothing', async () => {
    const s = stub();
    await expect(
      act(
        s,
        REFERENCE_PATH,
        { tenant_id: TENANT, reference: 'INV-1' },
        { ...OWNER, orgId: 'org-a' }
      )
    ).rejects.toBeInstanceOf(BillingError);
    expect(s.writes).toEqual([]);
  });
});

describe("the data layer's own refusal of a billing change", () => {
  const refusals: [string, Error, string][] = [
    ['a reference it does not accept', new InvalidBillingReferenceError(), REFUSED_REFERENCE_PATH],
    ['a state it does not recognise', new InvalidPaymentStateError(), REFUSED_STATE_PATH],
    ['a tenant that cannot be billed', new TenantNotBillableError(), REFUSED_TENANT_PATH],
  ];
  for (const [what, refusal, page] of refusals) {
    it(`lands on its own page for ${what}, from either form, with no fault logged`, async () => {
      const s = stub(refusal);
      expect(await act(s, REFERENCE_PATH, { tenant_id: TENANT, reference: 'INV-1' })).toBe(page);
      expect(await act(s, STATE_PATH, { tenant_id: TENANT, state: 'paid' })).toBe(page);
      expect(s.writes).toHaveLength(2);
      expect(s.faults).toEqual([]);
    });
  }

  it('names a tenant the register does not hold apart, and logs it as a fault, from the reference form too', async () => {
    const s = stub(new TenantNotRegisteredError());
    expect(await act(s, REFERENCE_PATH, { tenant_id: TENANT, reference: 'INV-1' })).toBe(
      NOT_REGISTERED_PATH
    );
    expect(s.faults).toEqual([
      'BillingFault: a billing change named a tenant the register does not hold',
    ]);
  });

  it('throws any other failure rather than show it as a refusal', async () => {
    const failure = new Error('connection terminated');
    const s = stub(failure);
    await expect(act(s, REFERENCE_PATH, { tenant_id: TENANT, reference: 'INV-1' })).rejects.toBe(
      failure
    );
    await expect(act(s, STATE_PATH, { tenant_id: TENANT, state: 'paid' })).rejects.toBe(failure);
    expect(s.faults).toEqual([]);
  });
});
