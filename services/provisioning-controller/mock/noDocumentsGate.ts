import type { DocumentsGate } from '../src/service/documentsGate.js';

/**
 * A gate that finds nothing pending: for the in-memory mock, whose tenants
 * have no documents, and for the service's own smoke, which is about files,
 * state and the contract and not about documents. It is never in the image,
 * so no deployment can start with it: the real gate is the portal's.
 */
export const NO_DOCUMENTS_PENDING: DocumentsGate = {
  pending: () => Promise.resolve([]),
};

/** For `PROVISIONING_DOCUMENTS_GATE_MODULE`, so the smoke starts the real entry point as it is run. */
export function createDocumentsGate(): DocumentsGate {
  return NO_DOCUMENTS_PENDING;
}
