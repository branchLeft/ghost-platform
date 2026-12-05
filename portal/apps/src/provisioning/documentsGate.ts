import { ACCEPTABLE_KINDS, DocumentsReaderDb } from 'ghost-platform-portal-data/documents-reader';
import type { DocumentsGate } from 'ghost-platform-provisioning-controller/documents-gate';
import { readText, type FileReader } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';

/** The only part of the documents reader's data layer the gate reads. */
export type AcceptanceReader = Pick<DocumentsReaderDb, 'pendingAcceptances'>;

/** The reading of acceptance failed to answer in a kind a promotion can name. */
export class UnnamedDocumentError extends Error {
  constructor() {
    super('a pending document is not of a kind a tenant accepts');
    this.name = 'UnnamedDocumentError';
  }
}

const isAcceptable = (kind: string): kind is (typeof ACCEPTABLE_KINDS)[number] =>
  (ACCEPTABLE_KINDS as readonly string[]).includes(kind);

/**
 * The documents gate the provisioning API's approval waits on, over the portal
 * data layer's own rule for what a tenant has still to accept: the same
 * reading as the tenant's documents page, never a second copy of it. A
 * reading that fails rejects, and the approval is then refused.
 */
export function documentsGateOver(
  reader: AcceptanceReader,
  now: () => Date = () => new Date()
): DocumentsGate {
  return {
    pending: async (tenantId) =>
      (await reader.pendingAcceptances(tenantId, now())).map(({ kind }) => {
        if (!isAcceptable(kind)) throw new UnnamedDocumentError();
        return kind;
      }),
  };
}

const DATABASE_URL_FILE = 'PROVISIONING_DATABASE_URL_FILE';

/**
 * Rejected by a gate that was not given its connection file. The controller
 * reads `code`, not the class, because this module is loaded from this
 * package's build and shares no code with it; the value is the controller's
 * `documents-gate-not-configured`.
 */
export class GateNotConfiguredError extends Error {
  readonly code = 'documents-gate-not-configured';
  constructor() {
    super('documents gate not configured');
    this.name = 'GateNotConfiguredError';
  }
}

/** The gate of a deployment that sets no connection file: every promotion is refused by name. */
const UNCONFIGURED: DocumentsGate = {
  pending: () => Promise.reject(new GateNotConfiguredError()),
};

/**
 * The entry the provisioning service loads (`PROVISIONING_DOCUMENTS_GATE_MODULE`):
 * the gate over the documents reader role's reading of the portal database,
 * from the connection file `PROVISIONING_DATABASE_URL_FILE` names, which holds
 * the documents reader login's URL and never the owner's. The connection string
 * is read from the file and never from the environment, a log or an error.
 * With `PROVISIONING_DATABASE_URL_FILE` unset the gate is still made, and
 * refuses every promotion by name, so a deployment that has not been given the
 * file yet keeps its provisioning service running. A file that is named and
 * cannot be read is a mistake, and throws.
 *
 * @throws ConfigError
 */
export function createDocumentsGate(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader = readText
): DocumentsGate {
  const file = env[DATABASE_URL_FILE];
  if (file === undefined || file === '') return UNCONFIGURED;
  const connectionString = read(file).trim();
  const pool = createPortalPool({
    connectionString,
    onError: (line) => void process.stderr.write(`${line}\n`),
  });
  return documentsGateOver(new DocumentsReaderDb(pool));
}
