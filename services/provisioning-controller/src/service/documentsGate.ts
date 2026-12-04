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
   */
  pending(tenantId: string): Promise<readonly AcceptableDocument[]>;
}
