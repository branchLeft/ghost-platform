import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { connect, type PortalDb } from './db.js';

// The controller's append-only facts (table portal.controller_fact, migration
// 0031). The controller's login writes them through `record`: a PROMOTED or
// failed mark is keyed by its request and must name a live approval of that
// request (a trigger refuses any other); a host name is published or withdrawn.
// The lifecycle worker's login reads them through `promotedRequests` and
// `nameStates`. Latest row per host name wins; a name with no row is unknown,
// which the worker refuses. The worker maps a request to its demo through
// portal.move_approval, which its login cannot read yet (a named gap).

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
    switch (fact.kind) {
      case 'promoted':
        await this.db.execute(
          sql`INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', ${fact.requestId}, ${fact.approvalId})`
        );
        return;
      case 'failed':
        await this.db.execute(
          sql`INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason)
           VALUES ('failed', ${fact.requestId}, ${fact.approvalId}, ${fact.step}, ${fact.reason})`
        );
        return;
      case 'name_published':
      case 'name_withdrawn':
        await this.db.execute(
          sql`INSERT INTO portal.controller_fact (kind, hostname) VALUES (${fact.kind}, ${fact.hostname})`
        );
        return;
    }
  }

  /** Every request with a PROMOTED mark. The worker's login only. */
  async promotedRequests(): Promise<string[]> {
    const result = await this.db.execute(
      sql`SELECT request_id FROM portal.controller_fact WHERE kind = 'promoted'`
    );
    return (result.rows as { request_id: string }[]).map((row) => row.request_id);
  }

  /**
   * The latest state of every host name that has a fact: published or
   * withdrawn. A name with no fact is absent from the map, and the worker
   * treats it as unknown. The worker's login only.
   */
  async nameStates(): Promise<Map<string, 'published' | 'withdrawn'>> {
    const result = await this.db.execute(
      sql`SELECT DISTINCT ON (hostname) hostname, kind
         FROM portal.controller_fact
        WHERE hostname IS NOT NULL
        ORDER BY hostname, recorded_at DESC, fact_id DESC`
    );
    const rows = result.rows as { hostname: string; kind: string }[];
    const states = new Map<string, 'published' | 'withdrawn'>();
    for (const row of rows) {
      states.set(row.hostname, row.kind === 'name_published' ? 'published' : 'withdrawn');
    }
    return states;
  }
}
