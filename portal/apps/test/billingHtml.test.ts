import { describe, expect, it } from 'vitest';
import { renderBilling } from '../src/shell/billingHtml.js';

const CHANGED = new Date('2027-01-02T09:00:00Z');

describe('renderBilling, the tenant billing page', () => {
  it('shows the recorded reference, the state word and when it changed', () => {
    const html = renderBilling({
      billingReference: 'INV-2027-0007',
      paymentState: 'paid',
      stateChangedAt: CHANGED,
    });
    expect(html).toContain('INV-2027-0007');
    expect(html).toContain('BILLING_STATE_PAID');
    expect(html).toContain('2027-01-02T09:00:00.000Z');
    expect(html).not.toContain('BILLING_NONE_RECORDED');
  });

  it('says none is recorded when the owner has recorded no billing record', () => {
    const html = renderBilling(null);
    expect(html).toContain('BILLING_NONE_RECORDED');
    expect(html).not.toContain('BILLING_STATE_PAID');
  });

  it('shows a missing reference as a placeholder', () => {
    const html = renderBilling({
      billingReference: null,
      paymentState: 'unpaid',
      stateChangedAt: CHANGED,
    });
    expect(html).toContain('BILLING_REFERENCE_NONE');
    expect(html).toContain('BILLING_STATE_UNPAID');
  });

  it.each(['bogus', '', 'PAID'])('shows the state %j as unknown, never as paid', (state) => {
    const html = renderBilling({
      billingReference: null,
      paymentState: state,
      stateChangedAt: CHANGED,
    });
    expect(html).toContain('BILLING_STATE_UNKNOWN');
    expect(html).not.toContain('BILLING_STATE_PAID');
  });

  it('escapes a reference, so no markup reaches the page', () => {
    const html = renderBilling({
      billingReference: '<script>x</script>',
      paymentState: 'paid',
      stateChangedAt: CHANGED,
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('carries no form: the tenant cannot write its billing record', () => {
    const html = renderBilling({
      billingReference: null,
      paymentState: 'paid',
      stateChangedAt: CHANGED,
    });
    expect(html).not.toContain('<form');
  });
});
