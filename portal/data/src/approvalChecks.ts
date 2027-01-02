import type { PaymentState } from './billing.js';
import { isNoSignInOrganisation } from './tenant/noSignIn.js';
import { isPendingOrganisation } from './signup.js';

/**
 * What must be true of a real tenant before the owner's approval is recorded: it
 * came from a trial, it has paid, and its identity organisation is one a customer
 * can be let in by. One place decides it, so the database
 * write and the console's check before it can never disagree.
 */

/**
 * The approval was refused because there is no trial of the tenant's own to promote: its register
 * row names none (`no-trial`), or the approval names a trial that is not the one on the row
 * (`other-trial`). An approval is always the promotion of the trial the customer came from.
 */
export class TenantTrialError extends Error {
  constructor(readonly reason: 'no-trial' | 'other-trial' | 'trial-not-ended') {
    super(
      reason === 'no-trial'
        ? 'the tenant came from no trial'
        : reason === 'trial-not-ended'
          ? 'the trial this sign-up came from has not ended and was not linked to it'
          : 'the approval names a trial this tenant did not come from'
    );
    this.name = 'TenantTrialError';
  }
}

/** The approval was refused because the tenant has not paid; no billing record means unpaid. */
export class TenantNotPaidError extends Error {
  constructor() {
    super('the tenant has not paid');
    this.name = 'TenantNotPaidError';
  }
}

/** The approval was refused because a real tenant has no name. */
export class TenantNameMissingError extends Error {
  constructor() {
    super('the tenant has no name');
    this.name = 'TenantNameMissingError';
  }
}

/** The approval was refused because the tenant's identity organisation is neither a real id nor a sign-up's own mark. */
export class TenantSignInNotReadyError extends Error {
  constructor() {
    super('the tenant has no usable identity organisation');
    this.name = 'TenantSignInNotReadyError';
  }
}

/**
 * A real identity-provider id has no colon: the marks (`pending:`, `none:`) all
 * do, and so does any malformed spelling of one, which is therefore not real.
 */
const REAL_ORGANISATION = /^[^\s:]{1,200}$/;

/** Where a tenant's sign-in stands, as the owner's screen words it. */
export type SignInState =
  /** A real organisation, or a sign-up's own mark whose account holds its key: the customer can sign in now. */
  | 'ready'
  /** Neither, or a mark with no matching key, which no sign-up made: refused. */
  | 'refused'
  /** The estate's own demo-tenant, which no login reaches: left alone. */
  | 'exempt';

/** The register facts the checks read. */
export interface CheckedTenant {
  readonly tenantName: string | null;
  readonly zitadelOrgId: string;
  readonly slot: number | null;
  /** The key the tenant's account holds for its sign-up; null when it holds none. */
  readonly signupKey: string | null;
  /** The trial the tenant came from, linked by the database at sign-up; null when there is none. */
  readonly demoId: string | null;
  /**
   * True when the sign-up's key matches a trial that has not ended but was not linked at sign-up (it
   * was queued, being built, or frozen then). Such a sign-up has no trial to promote yet, so it is
   * refused. Optional: left out, it is false.
   */
  readonly unlinkedTrialOpen?: boolean;
}

const DEMO_TENANT = { name: 'demo-tenant', organisation: 'none:demo-tenant', slot: 0 } as const;

/** The estate's own demo-tenant at slot 0: no customer, no login, no invoice. */
export function isDemoTenantSlotZero(tenant: CheckedTenant): boolean {
  return (
    tenant.tenantName === DEMO_TENANT.name &&
    tenant.slot === DEMO_TENANT.slot &&
    tenant.zitadelOrgId === DEMO_TENANT.organisation
  );
}

export function signInOf(tenant: CheckedTenant): SignInState {
  if (isDemoTenantSlotZero(tenant)) return 'exempt';
  if (REAL_ORGANISATION.test(tenant.zitadelOrgId)) return 'ready';
  // The customer signs in by the mark, and the sign-up wrote it and the account's key together,
  // so a mark the account does not vouch for was not made by a sign-up.
  return isPendingOrganisation(tenant.zitadelOrgId) &&
    tenant.zitadelOrgId === `pending:${tenant.signupKey ?? ''}`
    ? 'ready'
    : 'refused';
}

/**
 * Whether a tenant is the one a paid sign-up made with no trial: its account holds the sign-up's
 * key, and its organisation is still the sign-up's own mark or a real identity-provider id. Only
 * such a tenant may be approved without a trial; every other tenant with none is refused.
 */
export function isPaidSignUp(tenant: CheckedTenant): boolean {
  if (tenant.signupKey === null) return false;
  return (
    tenant.zitadelOrgId === `pending:${tenant.signupKey}` ||
    REAL_ORGANISATION.test(tenant.zitadelOrgId)
  );
}

/** The rules the approval is held to, in the order they are reported. */
export type CheckFailure =
  | 'no-trial'
  | 'trial-not-ended'
  | 'not-paid'
  | 'name-missing'
  | 'sign-in-not-ready'
  | 'no-open-hold';

/**
 * Every rule a real tenant fails. `payment` is null when the tenant has no
 * billing record, which is unpaid. The demo-tenant is held to neither.
 * `holdOpen` says whether the approval's trial has its upgrade hold open; it is
 * asked only for a move, so it defaults to open and a sign-up with no trial is not held to it.
 */
export function failedChecks(
  tenant: CheckedTenant,
  payment: PaymentState | null,
  holdOpen = true
): CheckFailure[] {
  if (isDemoTenantSlotZero(tenant)) return [];
  const failed: CheckFailure[] = [];
  // First: a tenant with no trial of its own is refused, unless a paid sign-up made it (see
  // `isPaidSignUp`). A sign-up whose trial is still open but was not linked is refused too: that
  // trial is not promoted by an approval, and the customer would be given an empty site.
  if (tenant.demoId === null) {
    if (tenant.unlinkedTrialOpen === true) failed.push('trial-not-ended');
    else if (!isPaidSignUp(tenant)) failed.push('no-trial');
  }
  if (payment !== 'paid') failed.push('not-paid');
  if (tenant.tenantName === null) failed.push('name-missing');
  if (signInOf(tenant) === 'refused') failed.push('sign-in-not-ready');
  if (!holdOpen) failed.push('no-open-hold');
  return failed;
}

/** The mark an erased tenant's organisation carries, set by tenant erasure; a return is not designed. */
export const ERASED_ORGANISATION_PREFIX = 'erased:';

/**
 * Why a tenant's sign-in cannot work, so the owner's screen can say which of the three it is:
 * an internal tenant no login may reach (`none:`), a tenant that has left (`erased:`), or any
 * other organisation that can never be matched to a customer (a placeholder with no key, or a
 * malformed one). Only meaningful for a tenant `signInOf` calls `refused`.
 */
export type SignInRefusal = 'no-sign-in' | 'left' | 'broken';

export function signInRefusalOf(organisationId: string): SignInRefusal {
  if (isNoSignInOrganisation(organisationId)) return 'no-sign-in';
  if (organisationId.startsWith(ERASED_ORGANISATION_PREFIX)) return 'left';
  return 'broken';
}

/** Throws the error for the first rule failed, payment first. */
export function assertApprovable(tenant: CheckedTenant, payment: PaymentState | null): void {
  const [first] = failedChecks(tenant, payment);
  // The trial comes before payment, as in `failedChecks`.
  if (first === 'no-trial') throw new TenantTrialError('no-trial');
  if (first === 'trial-not-ended') throw new TenantTrialError('trial-not-ended');
  if (first === 'not-paid') throw new TenantNotPaidError();
  if (first === 'name-missing') throw new TenantNameMissingError();
  if (first === 'sign-in-not-ready') throw new TenantSignInNotReadyError();
}
