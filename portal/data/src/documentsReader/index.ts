import { asc, desc, eq, lte } from 'drizzle-orm';
import type { Pool } from 'pg';
import { connect, enterRole, type PortalDb, type Tx } from '../db.js';
import { deriveDocumentView, pendingDocuments, type DocumentView } from '../documents.js';
import { documentAcceptance, documentVersion } from '../schema.js';
import { parseTenantId } from '../tenantId.js';

export { ACCEPTABLE_KINDS, type AcceptableKind, type DocumentView } from '../documents.js';

/**
 * The provisioning service's documents gate: a separate entry point on purpose,
 * used by that service alone. The pool it takes is connected as a login that is a
 * member of `portal_documents_reader` alone, a role that can read the published
 * document versions and, on the acceptances, the three columns that say which
 * version of which document each tenant accepted. It can write nothing, and it
 * cannot read who accepted or when, or anything of the register, the accounts or
 * any other table (see the README).
 */
export class DocumentsReaderDb {
  private readonly db: PortalDb;

  constructor(pool: Pool) {
    this.db = connect(pool);
  }

  /** One unit of work as the `portal_documents_reader` role. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_documents_reader');
      return work(tx);
    });
  }

  /**
   * The documents in force at `now` that `tenantId` has not accepted at that
   * version, in the order of `ACCEPTABLE_KINDS`: the read behind the gate a
   * promotion waits on. The same rule as the tenant's own view of what awaits
   * it (`pendingDocuments`), read across tenants for the one named. A tenant
   * with no acceptance at all has every document in force pending, so one that
   * is not registered is never let through. It writes nothing.
   */
  async pendingAcceptances(tenantId: string, now: Date): Promise<DocumentView[]> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const current = await tx
        .selectDistinctOn([documentVersion.kind])
        .from(documentVersion)
        .where(lte(documentVersion.effectiveAt, now))
        .orderBy(asc(documentVersion.kind), desc(documentVersion.version));
      const accepted = await tx
        .select({ kind: documentAcceptance.kind, version: documentAcceptance.version })
        .from(documentAcceptance)
        .where(eq(documentAcceptance.tenantId, id));
      return pendingDocuments(current.map(deriveDocumentView), accepted);
    });
  }
}
