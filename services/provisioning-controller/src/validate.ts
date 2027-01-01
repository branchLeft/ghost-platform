import { MEDIA_MODES, type RegisterEntry } from './ports.js';

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const OPAQUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The tenant-name rule, which a slug is held to: it is the same name the tenant's own database takes. */
const SLUG = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
const MAX_SLUG_LENGTH = 26;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

export const isSiteSlug = (slug: string): boolean =>
  SLUG.test(slug) && slug.length <= MAX_SLUG_LENGTH;

/**
 * A state prefix must not name the tenant: it may not be the tenant id, the
 * slot, the media folder, or contain the slot's name. The register assigns a
 * random identifier, so a value that names the tenant was not drawn at random.
 */
const isNotDerived = (entry: RegisterEntry): boolean => {
  const folder = entry.stateFolder.toLowerCase();
  const slot = entry.appHostSlot.toLowerCase();
  if (folder === entry.tenantId.toLowerCase()) return false;
  if (folder === entry.mediaFolder.toLowerCase()) return false;
  if (slot.length > 0 && folder.includes(slot)) return false;
  return true;
};

/** Names the fields a register entry gets wrong; empty means usable. A missing value is refused, never guessed. */
export function invalidFields(entry: RegisterEntry): string[] {
  const bad: string[] = [];
  if (!OPAQUE.test(entry.mediaFolder)) bad.push('mediaFolder');
  if (!OPAQUE.test(entry.stateFolder) || !isNotDerived(entry)) bad.push('stateFolder');
  if (!OPAQUE.test(entry.mediaBucket)) bad.push('mediaBucket');
  if (!OPAQUE.test(entry.appHostSlot)) bad.push('appHostSlot');
  // An empty list is a private slot: the steps that need a public name are recorded not applicable.
  if (!entry.hostnames.every((h) => HOSTNAME.test(h))) bad.push('hostnames');
  if (entry.mail !== undefined && typeof entry.mail !== 'boolean') bad.push('mail');
  if (entry.backups !== undefined && typeof entry.backups !== 'boolean') bad.push('backups');
  if (
    entry.mediaMode !== undefined &&
    !(MEDIA_MODES as readonly unknown[]).includes(entry.mediaMode)
  ) {
    bad.push('mediaMode');
  }
  if (entry.imageDigest !== undefined && !IMAGE_DIGEST.test(entry.imageDigest)) {
    bad.push('imageDigest');
  }
  if (entry.slug !== undefined && !isSiteSlug(entry.slug)) bad.push('slug');
  return bad;
}
