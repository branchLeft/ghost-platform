import { describe, expect, it } from 'vitest';
import { bindTenant } from '../../data/src/tenant/index.js';
import {
  DELIVERY_WINDOW_DAYS,
  renderDeliveryPage,
  summariseOwnDelivery,
  type DeliveryEvent,
} from '../src/tenant/mailDelivery.js';

const OWN = '6f1c2a3e-0b1d-4c5e-8f70-123456789abc';
const OTHER = '0a0b0c0d-1e2f-4a5b-8c6d-7e8f9a0b1c2d';
const NOW = new Date('2026-12-26T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const event = (
  tenantId: string,
  outcome: DeliveryEvent['outcome'],
  daysAgo: number
): DeliveryEvent => ({
  tenantId,
  outcome,
  at: new Date(NOW.getTime() - daysAgo * DAY),
});

describe('summariseOwnDelivery', () => {
  const scope = bindTenant(OWN);

  it('counts each outcome for the bound site only', () => {
    const events = [
      event(OWN, 'SENT', 1),
      event(OWN, 'SENT', 2),
      event(OWN, 'DELIVERED', 2),
      event(OWN, 'DELAYED', 3),
      event(OWN, 'REFUSED', 4),
      event(OWN, 'SPAM', 5),
    ];
    expect(summariseOwnDelivery(scope, events, NOW)).toEqual({
      SENT: 2,
      DELIVERED: 1,
      DELAYED: 1,
      REFUSED: 1,
      SPAM: 1,
    });
  });

  it('refuses another site’s events: none of them are counted', () => {
    const events = [
      event(OWN, 'DELIVERED', 1),
      event(OTHER, 'DELIVERED', 1),
      event(OTHER, 'SPAM', 1),
    ];
    const counts = summariseOwnDelivery(scope, events, NOW);
    expect(counts.DELIVERED).toBe(1);
    expect(counts.SPAM).toBe(0);
  });

  it('leaves out events older than the 30-day window', () => {
    expect(DELIVERY_WINDOW_DAYS).toBe(30);
    const events = [event(OWN, 'DELIVERED', 29), event(OWN, 'DELIVERED', 31)];
    expect(summariseOwnDelivery(scope, events, NOW).DELIVERED).toBe(1);
  });

  it('leaves out events after now', () => {
    const future: DeliveryEvent = {
      tenantId: OWN,
      outcome: 'SENT',
      at: new Date(NOW.getTime() + DAY),
    };
    expect(summariseOwnDelivery(scope, [future], NOW).SENT).toBe(0);
  });
});

describe('renderDeliveryPage', () => {
  it('shows counts as numbers and no reader address', () => {
    const html = renderDeliveryPage({ SENT: 3, DELIVERED: 2, DELAYED: 0, REFUSED: 1, SPAM: 0 });
    expect(html).toContain('DELIVERY_SENT');
    expect(html).toContain('>3<');
    expect(html).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });
});
