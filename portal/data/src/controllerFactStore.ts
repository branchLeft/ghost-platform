import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { connect, enterRole, type PortalDb, type Tx } from './db.js';

// The controller's append-only facts (table portal.controller_fact, migration
// 0032). The controller's login writes them through `record`: a PROMOTED or
// failed mark is keyed by its request and must name a live approval of that
// request (a trigger refuses any other); a host name is published or withdrawn.
// The lifecycle worker's login (portal_provisioner) reads them through
// `promotedRequests` and `nameStates`. Latest row per host name wins; a name
// with no row is unknown, which the worker refuses.

export type ControllerFact =
  | { readonly kind: 'promoted'; readonly requestId: string; readonly approvalId: string }
  | {
      readonly kind: 'failed';
      readonly requestId: string;
      readonly approvalId: string;
      readonly step: string;
      readonly reason: string;
    }
  | { readonly kind: 'name_published'; readonly hostname: string }
  | { readonly kind: 'name_withdrawn'; readonly hostname: string };

export class ControllerFactStore {
  private readonly db: PortalDb;

  constructor(pool: pg.Pool) {
    this.db = connect(pool);
  }

  /** Appends one fact. The controller's login only; nothing is ever changed. */
  async record(fact: ControllerFact): Promise<void> {
    await this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_controller');
      await this.insert(tx, fact);
    });
  }

  /** A read as the worker's role, which its login holds but does not inherit. */
  private asWorker<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_provisioner');
      return work(tx);
    });
  }

  private async insert(tx: Tx, fact: ControllerFact): Promise<void> {
    switch (fact.kind) {
      case 'promoted':
        await tx.execute(
          sql`INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', ${fact.requestId}, ${fact.approvalId})`
        );
        return;
      case 'failed':
        await tx.execute(
          sql`INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason)
           VALUES ('failed', ${fact.requestId}, ${fact.approvalId}, ${fact.step}, ${fact.reason})`
        );
        return;
      case 'name_published':
      case 'name_withdrawn':
        await tx.execute(
          sql`INSERT INTO portal.controller_fact (kind, hostname) VALUES (${fact.kind}, ${fact.hostname})`
        );
        return;
    }
  }

  /**
   * Every request with a PROMOTED mark, with the demo its approval names. The
   * worker's login only. Reads portal.move_approval's request_id and demo_id,
   * the two columns portal_provisioner is granted there.
   */
  async promotedRequests(): Promise<{ readonly demoId: string; readonly requestId: string }[]> {
    const result = await this.asWorker((tx) =>
      tx.execute(
        sql`SELECT DISTINCT f.request_id, a.demo_id
         FROM portal.controller_fact f
         JOIN portal.move_approval a ON a.request_id = f.request_id
        WHERE f.kind = 'promoted'`
      )
    );
    return (result.rows as { request_id: string; demo_id: string }[]).map((row) => ({
      requestId: row.request_id,
      demoId: row.demo_id,
    }));
  }

  /**
   * The latest state of every host name that has a fact: published or
   * withdrawn. A name with no fact is absent from the map, and the worker
   * treats it as unknown. The worker's login only.
   */
  async nameStates(): Promise<Map<string, 'published' | 'withdrawn'>> {
    const result = await this.asWorker((tx) =>
      tx.execute(
        sql`SELECT DISTINCT ON (hostname) hostname, kind
         FROM portal.controller_fact
        WHERE hostname IS NOT NULL
        ORDER BY hostname, recorded_at DESC, fact_id DESC`
      )
    );
    const rows = result.rows as { hostname: string; kind: string }[];
    const states = new Map<string, 'published' | 'withdrawn'>();
    for (const row of rows) {
      states.set(row.hostname, row.kind === 'name_published' ? 'published' : 'withdrawn');
    }
    return states;
  }
}
