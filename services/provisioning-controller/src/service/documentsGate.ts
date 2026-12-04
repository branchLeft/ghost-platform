import type { AcceptableDocument } from '../generated/index.js';

/**
 * The documents gate an approval waits on: whether a tenant has accepted the
 * current version of every document it must. The data lives in the portal's
 * database, which this package does not import, so the service is given the
 * gate and a deployment wires it (see `loadDocumentsGate`).
 */
export interface DocumentsGate {
  /**
   * Each kind of document whose current version the tenant has not accepted,
   * by name; an empty list when it has accepted them all. Rejects when the
   * acceptance cannot be read: an approval is then refused, never let through.
   * Rejects with a `documents-gate-not-configured` error (see
   * `isGateNotConfigured`) when the deployment was not given what it needs to
   * read acceptance; the approval is then refused by that name.
   */
  pending(tenantId: string): Promise<readonly AcceptableDocument[]>;
}

/** The `code` a gate's rejection carries when the deployment has not configured it. */
export const GATE_NOT_CONFIGURED = 'documents-gate-not-configured';

/** What a gate rejects with when it has not been given what it needs to read acceptance. */
export class DocumentsGateNotConfiguredError extends Error {
  readonly code = GATE_NOT_CONFIGURED;
  constructor() {
    super('documents gate not configured');
    this.name = 'DocumentsGateNotConfiguredError';
  }
}

/**
 * Whether a rejection says the gate is not configured. Read by `code`, not by
 * class, because the gate module is loaded from another package's build and
 * need not share this module's copy of the class.
 */
export function isGateNotConfigured(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === GATE_NOT_CONFIGURED
  );
}

/** The gate of a deployment with no gate module set: every promotion is refused by name. */
export const UNCONFIGURED_GATE: DocumentsGate = {
  pending: () => Promise.reject(new DocumentsGateNotConfiguredError()),
};
