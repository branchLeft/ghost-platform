// Pure picture-switch rule: no Pulumi import, so it runs and tests without the cloud SDK.

/**
 * `STORAGE_GATEWAY_PICTURE_CHECK` as the storage gateway reads it: unset or
 * `false` is off, `true` is on, and any other value stops the deploy. Off is the
 * fail-closed reading, so an unset variable keeps every ungated site refused.
 */
export function pictureCheckFromEnv(value: string | undefined): boolean {
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('STORAGE_GATEWAY_PICTURE_CHECK must be true or false');
}

/** The owner's blog's slug: tenant zero, as render-core's name register holds it. */
export const OWNER_BLOG_SLUG = 'blog';

/**
 * Picture-switch passphrase rule, enforced here because the render-core this
 * package pins predates `validateTenantStack`'s `pictureCheck` option. While the
 * image check is off, every site except the owner's blog keeps its passphrase
 * gate; the owner's blog is ungated only while no other account can upload to it.
 * Throws before anything renders.
 */
export function assertPictureGate(
  descriptor: { readonly slug: string; readonly gate: { readonly kind: string } },
  pictureCheck: boolean,
  blogHasOtherUploaders: boolean | undefined
): void {
  if (pictureCheck) return;
  if (descriptor.gate.kind !== 'none') return;
  if (descriptor.slug === OWNER_BLOG_SLUG && blogHasOtherUploaders !== true) return;
  throw new Error(
    'GhostTenant: the image check is off, so every site except the owner\'s blog must keep ' +
      'its passphrase gate. An ungated site is refused until the image check is on.'
  );
}
