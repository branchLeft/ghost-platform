import { escapeHtml } from './html.js';

/** The reading the tenant page shows; the storage layer's own view satisfies it. */
export interface BillingShown {
  readonly billingReference: string | null;
  readonly paymentState: string;
  readonly stateChangedAt: Date;
}

/**
 * The words for a payment state. Anything that is not exactly one of the three
 * known states is `unknown`, so no unrecognised value reads as paid. The words
 * are placeholders; the owner supplies the copy.
 */
function stateLabel(state: string): string {
  if (state === 'paid') return 'BILLING_STATE_PAID';
  if (state === 'unpaid') return 'BILLING_STATE_UNPAID';
  if (state === 'overdue') return 'BILLING_STATE_OVERDUE';
  return 'BILLING_STATE_UNKNOWN';
}

const time = (value: Date): string =>
  `<time datetime="${value.toISOString()}">${value.toISOString()}</time>`;

/**
 * The tenant's billing page: the placeholder heading, the opaque reference the
 * owner recorded (or a placeholder saying none is recorded yet), the payment
 * state word and when it last changed. Read-only: the tenant role cannot write
 * the record, so the page carries no form.
 */
export function renderBilling(billing: BillingShown | null): string {
  if (billing === null) {
    return '<h1>BILLING_HEADING</h1><p>BILLING_NONE_RECORDED</p>';
  }
  const reference =
    billing.billingReference === null
      ? 'BILLING_REFERENCE_NONE'
      : `<code>${escapeHtml(billing.billingReference)}</code>`;
  return `<h1>BILLING_HEADING</h1><dl><dt>BILLING_REFERENCE</dt><dd>${reference}</dd><dt>BILLING_PAYMENT_STATE</dt><dd>${stateLabel(billing.paymentState)}</dd><dt>BILLING_STATE_CHANGED_AT</dt><dd>${time(billing.stateChangedAt)}</dd></dl>`;
}
