import { describe, expect, it } from 'vitest';
import {
  assertBespokeThemeDelivery,
  BespokeThemeRefusedError,
  decideBespokeThemeDelivery,
} from '../../src/bespokeThemeGuard.js';

const theme = { themeId: 'branchleft-blog-theme', ownerTenantId: 'tenant-a' };

describe('bespoke theme delivery guard', () => {
  it('allows delivery to the site that owns the theme', () => {
    expect(decideBespokeThemeDelivery(theme, 'tenant-a')).toEqual({ allowed: true });
    expect(() => assertBespokeThemeDelivery(theme, 'tenant-a')).not.toThrow();
  });

  it('refuses delivery to a second site, naming the reason and no id', () => {
    expect(decideBespokeThemeDelivery(theme, 'tenant-b')).toEqual({
      allowed: false,
      reason: 'not-owner',
    });
    let caught: unknown;
    try {
      assertBespokeThemeDelivery(theme, 'tenant-b');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BespokeThemeRefusedError);
    expect((caught as Error).message).toBe('bespoke theme delivery refused: not-owner');
    expect((caught as Error).message).not.toContain('tenant-b');
  });

  it('fails closed when the theme has no recorded owner', () => {
    const unowned = { themeId: 'x', ownerTenantId: '' };
    expect(decideBespokeThemeDelivery(unowned, '')).toEqual({ allowed: false, reason: 'no-owner' });
    expect(decideBespokeThemeDelivery(unowned, 'tenant-a')).toEqual({
      allowed: false,
      reason: 'no-owner',
    });
  });

  it('fails closed when the target has no tenant id', () => {
    expect(decideBespokeThemeDelivery(theme, '')).toEqual({ allowed: false, reason: 'no-target' });
    expect(() => assertBespokeThemeDelivery(theme, '')).toThrow(BespokeThemeRefusedError);
  });
});
