/**
 * The alpha owner: the one person who may upgrade a trial to Essentials and make a sign-up with no
 * trial, while the alpha runs. They are known by sign-in subject (`PORTAL_ALPHA_OWNER_SUBJECT`) or
 * by the address the sign-in service has verified (`PORTAL_ALPHA_OWNER_ADDRESS`), both read from
 * configuration, never from a name in code. Default refusing: with neither configured, nobody may.
 */
export const ALPHA_OWNER_VARIABLE = 'PORTAL_ALPHA_OWNER_SUBJECT';
export const ALPHA_OWNER_ADDRESS_VARIABLE = 'PORTAL_ALPHA_OWNER_ADDRESS';

export interface AlphaOwner {
  readonly subject?: string | undefined;
  readonly address?: string | undefined;
}

/** The alpha owner's subject, trimmed; unset or blank is absent. */
export function parseAlphaOwnerSubject(value: string | undefined): string | undefined {
  const subject = value?.trim() ?? '';
  return subject === '' ? undefined : subject;
}

/**
 * An address in the form it is compared in: trimmed and lower case, with its local part kept
 * whole, a `+tag` included: an address with a tag is a different address from its base. Anything
 * but exactly one `@` between a non-empty local part and domain, all printable ASCII with no
 * space, is no address. ASCII only, so lower-casing cannot fold another character into one of
 * the owner's.
 */
export function comparableAddress(value: string | undefined): string | undefined {
  const parts = (value?.trim() ?? '').split('@');
  if (parts.length !== 2 || !parts.every((part) => /^[!-~]+$/.test(part))) return undefined;
  const [local = '', domain = ''] = parts.map((part) => part.toLowerCase());
  return local === '' ? undefined : `${local}@${domain}`;
}

/** The line to log when the address setting is set but unreadable. It never holds the value. */
export function alphaOwnerAddressWarning(value: string | undefined): string | undefined {
  if ((value?.trim() ?? '') === '' || comparableAddress(value) !== undefined) return undefined;
  return `${ALPHA_OWNER_ADDRESS_VARIABLE} is not an e-mail address; it is treated as unset`;
}

/**
 * Whether the signed-in person is the configured alpha owner. `person.address` must be one the
 * sign-in service has verified.
 */
export function mayUpgradeDuringAlpha(
  owner: AlphaOwner,
  person: { readonly subject: string; readonly address?: string | undefined }
): boolean {
  if (owner.subject !== undefined && owner.subject !== '' && person.subject === owner.subject) {
    return true;
  }
  const address = comparableAddress(owner.address);
  return address !== undefined && comparableAddress(person.address) === address;
}

/** What a refused person reads, word for word, from the owner. Shown in place of the refused page. */
export const ALPHA_REFUSAL_SENTENCE =
  'Paid plans are not available until private beta. Reach out for more info.';
