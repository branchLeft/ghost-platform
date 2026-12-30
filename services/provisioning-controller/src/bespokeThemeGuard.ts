/**
 * The ownership guard for a bespoke theme. A bespoke theme is delivered to the one site that owns
 * it and to no other, so every delivery asks this guard first. It is a pure function of two
 * values, the theme's owner as the portal database records it and the site the install targets:
 * it reads nothing, writes nothing and names no tenant in its refusal.
 *
 * It fails closed. A theme with no recorded owner, or a target with no tenant id, is refused: an
 * empty value never matches an empty value.
 */

/** The owner of one bespoke theme, as the portal database records it. */
export interface BespokeThemeOwner {
  readonly themeId: string;
  readonly ownerTenantId: string;
}

export type BespokeThemeDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'no-owner' | 'no-target' | 'not-owner' };

/** Decides whether `targetTenantId` may receive the theme. Refusals name a reason, never an id. */
export function decideBespokeThemeDelivery(
  theme: BespokeThemeOwner,
  targetTenantId: string
): BespokeThemeDecision {
  if (theme.ownerTenantId === '') {
    return { allowed: false, reason: 'no-owner' };
  }
  if (targetTenantId === '') {
    return { allowed: false, reason: 'no-target' };
  }
  if (theme.ownerTenantId !== targetTenantId) {
    return { allowed: false, reason: 'not-owner' };
  }
  return { allowed: true };
}

/** A delivery to a site that does not own the theme. The message carries the reason only. */
export class BespokeThemeRefusedError extends Error {
  readonly reason: 'no-owner' | 'no-target' | 'not-owner';
  constructor(reason: 'no-owner' | 'no-target' | 'not-owner') {
    super(`bespoke theme delivery refused: ${reason}`);
    this.name = 'BespokeThemeRefusedError';
    this.reason = reason;
  }
}

/** Throws `BespokeThemeRefusedError` unless the target site owns the theme. */
export function assertBespokeThemeDelivery(theme: BespokeThemeOwner, targetTenantId: string): void {
  const decision = decideBespokeThemeDelivery(theme, targetTenantId);
  if (!decision.allowed) {
    throw new BespokeThemeRefusedError(decision.reason);
  }
}
