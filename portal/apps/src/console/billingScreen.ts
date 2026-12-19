import {
  BILLING_REFERENCE_PATTERN,
  InvalidBillingReferenceError,
  InvalidPaymentStateError,
  PAYMENT_STATES,
  TenantNotBillableError,
  TenantNotRegisteredError,
  type BillingView,
  type OwnerDb,
} from 'ghost-platform-portal-data/owner';
import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';

type Page = (bound: true, identity: Signed) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

export interface BillingScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

/** What the shell logs when a billing change is refused by the owner check: the name, never the message. */
export class BillingError extends Error {
  constructor(step: string) {
    super(step);
    this.name = 'BillingError';
  }
}

export const BILLING_PATH = '/billing';
export const REFERENCE_PATH = '/billing/reference';
export const STATE_PATH = '/billing/state';
export const SAVED_PATH = '/billing/saved';
export const REFUSED_REFERENCE_PATH = '/billing/refused/reference';
export const REFUSED_STATE_PATH = '/billing/refused/state';
export const REFUSED_TENANT_PATH = '/billing/refused/tenant';
/**
 * Where a change for a tenant the register does not hold lands: a payment for a sign-up that
 * lapsed, or an id that never was one. It says so by name and is logged as a named fault, so a
 * payment received for a freed sign-up is never turned away without a word.
 */
export const NOT_REGISTERED_PATH = '/billing/refused/not-registered';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHAPE = new RegExp(BILLING_REFERENCE_PATTERN);
/**
 * The card-number backstop, the same expression as CARD_NUMBER_LIKE_PATTERN in
 * portal/data/src/billing.ts (not exported from the owner entry point). The data
 * layer refuses it again, so this copy is the screen's first refusal, not the only one.
 */
const CARD_LIKE = /^([_.:-]?[0-9]){12,}$/;
/**
 * An IBAN: two letters, two check digits, then 10 to 30 letters or digits. The
 * data layer has no such rule, so this is the only refusal of a bank account
 * in IBAN form; an invoice reference of that shape is refused too, by design.
 */
const IBAN_LIKE = /^[A-Za-z]{2}[0-9]{2}[A-Za-z0-9]{10,30}$/;
const REFERENCE_MAX = 64;

const STATE_LABEL: Readonly<Record<(typeof PAYMENT_STATES)[number], string>> = {
  unpaid: 'STATE_UNPAID',
  paid: 'STATE_PAID',
  overdue: 'STATE_OVERDUE',
};

/**
 * A billing reference the owner typed, checked before the data layer is asked.
 * Empty clears the reference. Nothing is trimmed: the value is stored as given,
 * so a value that does not fit is refused, not repaired.
 */
export function referenceIsAcceptable(value: string): boolean {
  if (value === '') return true;
  return (
    value.length <= REFERENCE_MAX &&
    SHAPE.test(value) &&
    !CARD_LIKE.test(value) &&
    !IBAN_LIKE.test(value)
  );
}

/**
 * The owner console's billing screen: the owner records a tenant's invoice
 * reference and sets its payment state (paid, unpaid, overdue), and sees the
 * overdue tenants. The data layer's `setPaymentState` and `setBillingReference`
 * do the writes; this screen only checks, refuses and shows.
 *
 * Each change runs only for a session whose organisation is the owner's: the
 * console's verifier already admits only that organisation holding the owner
 * role, and this checks again before anything is written. Approval of a new
 * customer does not read or depend on this screen's state.
 */
export function createBillingScreen(
  db: Pick<OwnerDb, 'setPaymentState' | 'setBillingReference' | 'listOverdue' | 'listBilling'>,
  ownerOrgId: string,
  onFault: (line: string) => void = () => undefined
): BillingScreen {
  const form: Page = async () => {
    const [overdue, billed] = await Promise.all([db.listOverdue(), db.listBilling()]);
    const states = PAYMENT_STATES.map(
      (state) => `<option value="${escapeHtml(state)}">${STATE_LABEL[state]}</option>`
    ).join('');
    return `<h1>BILLING_HEADING</h1>${billedList(billed)}${overdueList(overdue)}
<form method="post" action="${REFERENCE_PATH}"><p><label>BILLING_TENANT_ID <input type="text" name="tenant_id" required></label></p>
<p><label>BILLING_REFERENCE <input type="text" name="reference" maxlength="${REFERENCE_MAX}"></label></p>
<p><button type="submit">BILLING_SAVE_REFERENCE</button></p></form>
<form method="post" action="${STATE_PATH}"><p><label>BILLING_TENANT_ID <input type="text" name="tenant_id" required></label></p>
<p><label>BILLING_STATE <select name="state">${states}</select></label></p>
<p><button type="submit">BILLING_SAVE_STATE</button></p></form>`;
  };

  const outcome =
    (line: string): Page =>
    () =>
      Promise.resolve(`<p>${line}</p><p><a href="${BILLING_PATH}">BACK_TO_BILLING</a></p>`);

  const reference: Action = async (_bound, identity, fields) => {
    if (identity.orgId !== ownerOrgId) throw new BillingError('not-owner');
    const tenant = fields.get('tenant_id') ?? '';
    const value = fields.get('reference') ?? '';
    if (!UUID.test(tenant)) return REFUSED_TENANT_PATH;
    if (!referenceIsAcceptable(value)) return REFUSED_REFERENCE_PATH;
    try {
      await db.setBillingReference(tenant, value === '' ? null : value);
    } catch (error) {
      return refusalFor(error, onFault);
    }
    return SAVED_PATH;
  };

  const state: Action = async (_bound, identity, fields) => {
    if (identity.orgId !== ownerOrgId) throw new BillingError('not-owner');
    const tenant = fields.get('tenant_id') ?? '';
    const value = fields.get('state') ?? '';
    if (!UUID.test(tenant)) return REFUSED_TENANT_PATH;
    if (!(PAYMENT_STATES as readonly string[]).includes(value)) return REFUSED_STATE_PATH;
    try {
      await db.setPaymentState(tenant, value);
    } catch (error) {
      return refusalFor(error, onFault);
    }
    return SAVED_PATH;
  };

  return {
    nav: [{ label: 'NAV_BILLING', href: BILLING_PATH }],
    pages: {
      [BILLING_PATH]: form,
      [SAVED_PATH]: outcome('BILLING_SAVED'),
      [REFUSED_REFERENCE_PATH]: outcome('BILLING_REFERENCE_REFUSED'),
      [REFUSED_STATE_PATH]: outcome('BILLING_STATE_REFUSED'),
      [REFUSED_TENANT_PATH]: outcome('BILLING_TENANT_REFUSED'),
      [NOT_REGISTERED_PATH]: outcome('BILLING_TENANT_NOT_REGISTERED'),
    },
    actions: { [REFERENCE_PATH]: reference, [STATE_PATH]: state },
  };
}

/** The data layer's refusals name a page; anything else is not the owner's to see, so it is thrown. */
function refusalFor(error: unknown, onFault: (line: string) => void): string {
  if (error instanceof InvalidBillingReferenceError) return REFUSED_REFERENCE_PATH;
  if (error instanceof InvalidPaymentStateError) return REFUSED_STATE_PATH;
  if (error instanceof TenantNotRegisteredError) {
    onFault('BillingFault: a billing change named a tenant the register does not hold');
    return NOT_REGISTERED_PATH;
  }
  if (error instanceof TenantNotBillableError) return REFUSED_TENANT_PATH;
  throw error;
}

/**
 * Every billed tenant with its reference and state, for reading only: nothing
 * on this table changes a record. Every value is escaped.
 */
function billedList(rows: readonly BillingView[]): string {
  if (rows.length === 0) return '<h2>BILLING_ALL_HEADING</h2><p>BILLING_ALL_NONE</p>';
  const items = rows
    .map(
      (row) =>
        `<tr><td><code>${escapeHtml(row.tenantId)}</code></td><td>${escapeHtml(row.billingReference ?? '')}</td><td>${STATE_LABEL[row.paymentState]}</td><td>${escapeHtml(row.stateChangedAt.toISOString())}</td></tr>`
    )
    .join('');
  return `<h2>BILLING_ALL_HEADING</h2><table><tr><th>BILLING_TENANT_ID</th><th>BILLING_REFERENCE</th><th>BILLING_STATE</th><th>BILLING_CHANGED</th></tr>${items}</table>`;
}

/** The overdue tenants, each by id, with its reference. Every value is escaped. */
function overdueList(rows: readonly BillingView[]): string {
  if (rows.length === 0) return '<h2>BILLING_OVERDUE_HEADING</h2><p>BILLING_OVERDUE_NONE</p>';
  const items = rows
    .map(
      (row) =>
        `<li><code>${escapeHtml(row.tenantId)}</code> ${escapeHtml(row.billingReference ?? '')} ${escapeHtml(row.stateChangedAt.toISOString())}</li>`
    )
    .join('');
  return `<h2>BILLING_OVERDUE_HEADING</h2><ul>${items}</ul>`;
}
