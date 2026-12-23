import { describe, expect, it } from 'vitest';
import type { OpenHold } from 'ghost-platform-portal-data/owner';
import { createHoldsScreen, HOLDS_PATH } from '../src/console/holdsScreen.js';

// The owner's read-only list of open upgrade holds (issue #6006): every open hold, with its customer,
// slot and time, and no button. The rows come oldest first from the data layer.

const NOW = new Date('2027-01-10T00:00:00Z');

async function pageWith(holds: readonly OpenHold[]): Promise<string> {
  const screen = createHoldsScreen({ openHolds: async () => [...holds] }, () => NOW);
  const page = screen.pages[HOLDS_PATH];
  if (page === undefined) throw new Error('the holds page is not registered');
  return page(true, {} as never, new URLSearchParams());
}

const alpha: OpenHold = {
  holdId: '11111111-1111-4111-8111-111111111111',
  demoId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
  customer: 'held-alpha',
  slot: 3,
  askedAt: new Date('2027-01-01T00:00:00Z'),
};
const beta: OpenHold = {
  ...alpha,
  holdId: '44444444-4444-4444-8444-444444444444',
  customer: 'held-beta',
  slot: null,
  askedAt: new Date('2027-01-08T12:00:00Z'),
};

describe('the owner sees every open hold, read-only (issue #6006)', () => {
  it('lists each hold with its customer, slot, time and days open, in the order given', async () => {
    const body = await pageWith([alpha, beta]);
    expect(body.indexOf('held-alpha')).toBeLessThan(body.indexOf('held-beta'));
    expect(body).toContain('>3<');
    expect(body).toContain('2027-01-01T00:00:00.000Z');
    expect(body).toContain('HOLDS_OPEN_FOR_DAYS 9');
    expect(body).toContain('HOLDS_OPEN_FOR_DAYS 1');
  });

  it('says there are none when no hold is open', async () => {
    expect(await pageWith([])).toContain('HOLDS_NONE');
  });

  it('shows a missing customer name or slot as a placeholder, and escapes a name', async () => {
    const body = await pageWith([
      { ...alpha, customer: null, slot: null },
      { ...beta, customer: '<b>x</b>' },
    ]);
    expect(body).toContain('HOLDS_NO_NAME');
    expect(body).toContain('HOLDS_NO_SLOT');
    expect(body).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(body).not.toContain('<b>x</b>');
  });

  it('offers no form and no button: the list only reads', async () => {
    const body = await pageWith([alpha]);
    expect(body).not.toContain('<form');
    expect(body).not.toContain('<button');
  });
});
