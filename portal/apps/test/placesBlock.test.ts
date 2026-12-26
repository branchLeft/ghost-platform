import { describe, expect, it } from 'vitest';
import { renderPlacesBlock } from '../src/tenant/site.js';

describe('renderPlacesBlock', () => {
  it('shows the free count with the approved words', () => {
    const html = renderPlacesBlock({ kind: 'figure', free: 12, total: 20 });
    expect(html).toContain('12 of 20 places free');
    expect(html).not.toContain('Every place is taken');
  });

  it('shows the queue ask when every place is taken', () => {
    const html = renderPlacesBlock({ kind: 'figure', free: 0, total: 20 });
    expect(html).toContain('Every place is taken');
    expect(html).toContain('You join the queue, and your portal shows your place in it.');
    expect(html).toContain('A place is given when your request is approved.');
  });

  it('shows no number at all when the count is unreadable', () => {
    expect(renderPlacesBlock({ kind: 'unreadable' })).toBe('');
    expect(renderPlacesBlock(undefined)).toBe('');
  });
});
