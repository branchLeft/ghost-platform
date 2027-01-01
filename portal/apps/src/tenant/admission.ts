import {
  createTokenVerifier,
  ROLE_PROSPECT,
  ROLE_TENANT_ADMIN,
  type TokenVerifier,
  type TokenVerifierOptions,
  withConfirmedAddress,
} from 'ghost-platform-identity/dist/index.js';
import type { TenantScope } from 'ghost-platform-portal-data/tenant';
import type { Signed } from '../shell/app.js';

/** The two reads admission makes of the register, each afresh. `TenantDb` satisfies it. */
export interface AdmissionReader {
  scopeForOrganisation(organisationId: string): Promise<TenantScope | null>;
  scopeForSignup(verifiedSubject: string): Promise<TenantScope | null>;
}

export interface AdmissionOptions extends Omit<
  TokenVerifierOptions,
  'requiredRole' | 'allowedOrgIds'
> {
  /** How the sign-in service is asked whether a customer's address is confirmed. */
  readonly fetch?: typeof fetch;
  /**
   * The organisation every customer signs up into. Absent (the sign-in service has not
   * been given one yet), nobody is admitted by their sign-up.
   */
  readonly prospectOrgId?: string;
}

export interface Admission {
  readonly verifier: TokenVerifier;
  /** The tenant a verified sign-in belongs to; null refuses it. */
  readonly bind: (identity: Signed) => Promise<TenantScope | null>;
}

/**
 * Who may sign in to the tenant portal, and to which tenant. There are two ways in:
 *
 * - A customer, by the one login they made to sign up. It lives in the prospect
 *   organisation, which every customer shares, so that organisation names no tenant:
 *   the tenant is the one the person's own subject signed up. It is there from the
 *   moment they sign up, before any approval. Their address must be confirmed: an
 *   account anybody can make proves nothing until then.
 * - A user of an organisation the register names, holding the tenant role there.
 *
 * The organisation the signed token carries picks the way, never the request, and the
 * two do not mix: the prospect organisation is never looked up as a tenant's own, even
 * if a register row names it, or one row would admit every customer to one tenant.
 */
export function createAdmission(reader: AdmissionReader, options: AdmissionOptions): Admission {
  const { prospectOrgId, fetch, ...shared } = options;
  const byOrganisation = createTokenVerifier({
    ...shared,
    requiredRole: ROLE_TENANT_ADMIN,
    // The register decides, at each sign-in: an organisation with no row, or a row
    // that cannot be signed in to, is refused, and a database failure rejects, which
    // the verifier turns into a refusal. Nothing is read once at start.
    allowedOrgIds: async (orgId) =>
      orgId !== prospectOrgId && (await reader.scopeForOrganisation(orgId)) !== null,
  });
  if (prospectOrgId === undefined) {
    return {
      verifier: byOrganisation,
      bind: ({ orgId }) => reader.scopeForOrganisation(orgId),
    };
  }
  const bySignup = createTokenVerifier({
    ...shared,
    requiredRole: ROLE_PROSPECT,
    allowedOrgIds: new Set([prospectOrgId]),
  });
  const confirmed = withConfirmedAddress(bySignup, { issuer: shared.issuer, fetch });
  return {
    verifier: {
      verify: async (token) => {
        const customer = await confirmed.verify(token);
        if (customer.ok) {
          // The address has done its work here; the portal keeps none in its sessions.
          return { ok: true, orgId: customer.orgId, subject: customer.subject };
        }
        const organisation = await byOrganisation.verify(token);
        if (organisation.ok) {
          return { ok: true, orgId: organisation.orgId, subject: organisation.subject };
        }
        // Refused by both: keep the customer's refusal, so its reason (an unconfirmed
        // address) is the one logged, not the organisation check's.
        return customer;
      },
    },
    bind: ({ orgId, subject }) =>
      orgId === prospectOrgId ? reader.scopeForSignup(subject) : reader.scopeForOrganisation(orgId),
  };
}
