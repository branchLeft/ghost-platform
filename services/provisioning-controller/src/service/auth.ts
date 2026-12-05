import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/**
 * Who a presented credential belongs to. `owner` is the owner console's
 * credential. `tenantOf` says which tenant a tenant credential was issued for,
 * or undefined when nobody issued the value. The service derives each tenant's
 * credential from the estate tenant key (`tenantCredential`), so none is ever
 * stored or placed per tenant; the mock keeps a fixed map of its own.
 */
export interface Credentials {
  readonly owner: string;
  /** The known tenant a presented value was issued for, or undefined when no known tenant was. */
  readonly tenantOf: (presented: string) => string | undefined;
  /** Whether a presented value is the credential issued for this tenant, known to the register or not. */
  readonly belongsTo: (presented: string, tenantId: string) => boolean;
}

export type Refusal = 'unauthenticated' | 'forbidden';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function same(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

/** The credential the estate tenant key issues for one tenant: HMAC-SHA256, lower-case hex. */
export function tenantCredential(tenantKey: string, tenantId: string): string {
  return createHmac('sha256', tenantKey).update(tenantId).digest('hex');
}

/** Whether a presented value is the credential the key issues for this tenant. */
export function credentialMatches(tenantKey: string, tenantId: string, presented: string): boolean {
  return same(presented, tenantCredential(tenantKey, tenantId));
}

/** The known tenant a presented value is the credential of, or undefined when none is. */
export function issuedBy(
  tenantKey: string,
  tenants: readonly string[],
  presented: string
): string | undefined {
  return tenants.find((tenant) => credentialMatches(tenantKey, tenant, presented));
}

function issued(credentials: Credentials, presented: string | undefined): string | undefined {
  return presented === undefined ? undefined : credentials.tenantOf(presented);
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Undefined when the request may proceed; otherwise why it may not. */
export function authorizeOwner(
  credentials: Credentials,
  request: IncomingMessage
): Refusal | undefined {
  const ownerHeader = header(request, 'x-owner-credential');
  const tenantHeader = header(request, 'x-tenant-credential');
  if (same(ownerHeader, credentials.owner)) return undefined;
  if (ownerHeader === undefined && tenantHeader === undefined) return undefined;
  // A real credential of the other kind, in either header, is forbidden here;
  // anything nobody issued is unauthenticated.
  if (issued(credentials, tenantHeader) !== undefined) return 'forbidden';
  if (issued(credentials, ownerHeader) !== undefined) return 'forbidden';
  return 'unauthenticated';
}

export function authorizeTenant(
  credentials: Credentials,
  request: IncomingMessage,
  tenantId: string
): Refusal | undefined {
  const tenantHeader = header(request, 'x-tenant-credential');
  const ownerHeader = header(request, 'x-owner-credential');
  if (tenantHeader !== undefined && credentials.belongsTo(tenantHeader, tenantId)) return undefined;
  if (tenantHeader === undefined && ownerHeader === undefined) return undefined;
  if (issued(credentials, tenantHeader) !== undefined) return 'forbidden';
  if (same(tenantHeader, credentials.owner) || same(ownerHeader, credentials.owner)) {
    return 'forbidden';
  }
  return 'unauthenticated';
}
