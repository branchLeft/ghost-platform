/**
 * The account already holds an active demo slot. Raised when the register refuses a second
 * DEMO row (trigger `tenant_register_one_active_demo_per_account`, migration 0053). It names
 * no account and no demo.
 */
export class AccountHasActiveDemoError extends Error {
  constructor() {
    super('this account already has an active demo');
    this.name = 'AccountHasActiveDemoError';
  }
}

/** The constraint name the register's refusal carries for a second active demo. */
export const ACTIVE_DEMO_CONSTRAINT = 'tenant_register_one_active_demo_per_account';
