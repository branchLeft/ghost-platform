import { ACCEPTABLE_KINDS, OwnerDb } from 'ghost-platform-portal-data/owner';
import type { DocumentsGate } from 'ghost-platform-provisioning-controller/documents-gate';
import { requireEnv, readText, type FileReader } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';

/** The only part of the owner's data layer the gate reads. */
export type AcceptanceReader = Pick<OwnerDb, 'pendingAcceptances'>;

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
 * The entry the provisioning service loads (`PROVISIONING_DOCUMENTS_GATE_MODULE`):
 * the gate over the owner role's reading of the portal database, from the
 * connection file `PROVISIONING_DATABASE_URL_FILE` names. The connection string
 * is read from the file and never from the environment, a log or an error.
 *
 * @throws ConfigError
 */
export function createDocumentsGate(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader = readText
): DocumentsGate {
  const connectionString = read(requireEnv(env, DATABASE_URL_FILE)).trim();
  const pool = createPortalPool({
    connectionString,
    onError: (line) => void process.stderr.write(`${line}\n`),
  });
  return documentsGateOver(new OwnerDb(pool));
}
