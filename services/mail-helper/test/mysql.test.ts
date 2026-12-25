import { describe, expect, it } from 'vitest';
import {
  MysqlSendDb,
  DatabaseUnavailable,
  SETTINGS_SQL,
  STAFF_SQL,
  type ConnectionLike,
  type DbConfig,
} from '../src/store.js';
import { handleMessage, newCounters, type HelperDeps } from '../src/smtp.js';
import type { VerdictLine } from '../src/log.js';
import { CALLER, SENDER, SITE, STAFF, build, resetMail } from './fixtures.js';

// A stand-in for a mysql2 connection: it records every statement and answers as told. No driver, no network.
class StandIn implements ConnectionLike {
  queries: Array<{ sql: string; values: unknown[] }> = [];
  ended = false;
  destroyed = false;

  constructor(private readonly behaviour: { rows?: unknown[]; failQuery?: Error } = {}) {}

  async query(sql: string, values: unknown[]): Promise<[unknown, unknown]> {
    this.queries.push({ sql, values });
    if (this.behaviour.failQuery) throw this.behaviour.failQuery;
    return [this.behaviour.rows ?? [], []];
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

const CONFIG: DbConfig = {
  host: 'db.internal.test',
  port: 3306,
  user: 'ghost_site',
  password: 'PASSWORD-TEST-ONLY',
  database: 'ghost_site',
  connectTimeout: 4000,
};

describe('MysqlSendDb: one connection per send, two statements only', () => {
  it('opens one connection for the settings read and the staff read, and ends it on close', async () => {
    const conn = new StandIn({ rows: [] });
    let connects = 0;
    const db = new MysqlSendDb(CONFIG, async () => {
      connects++;
      return conn;
    });
    await db.query(SETTINGS_SQL, []);
    await db.query(STAFF_SQL, ['staff.one@site-owner.test']);
    await db.close();

    expect(connects).toBe(1);
    expect(conn.queries.map((q) => q.sql)).toEqual([SETTINGS_SQL, STAFF_SQL]);
    expect(conn.queries[1]!.values).toEqual(['staff.one@site-owner.test']);
    expect(conn.ended).toBe(true);
  });

  it('refuses any statement other than the two, before a connection is made', async () => {
    let connects = 0;
    const db = new MysqlSendDb(CONFIG, async () => {
      connects++;
      return new StandIn();
    });
    const err = await db.query('SELECT 1; DROP TABLE users', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseUnavailable);
    expect((err as DatabaseUnavailable).errorClass).toBe('database_query_failed');
    expect(connects).toBe(0);
  });

  it('turns a connect failure into a class name, never the driver text', async () => {
    const db = new MysqlSendDb(CONFIG, async () => {
      throw new Error('getaddrinfo ENOTFOUND db.internal.test');
    });
    const err = (await db.query(SETTINGS_SQL, []).catch((e: unknown) => e)) as DatabaseUnavailable;
    expect(err.errorClass).toBe('database_connect_failed');
    expect(String(err.message)).not.toContain('db.internal.test');
    expect(JSON.stringify(err)).not.toContain('db.internal.test');
  });

  it('turns a query failure into a class name, never the driver text', async () => {
    const conn = new StandIn({
      failQuery: new Error('Access denied for user ghost_site, password PASSWORD-TEST-ONLY'),
    });
    const db = new MysqlSendDb(CONFIG, async () => conn);
    const err = (await db.query(SETTINGS_SQL, []).catch((e: unknown) => e)) as DatabaseUnavailable;
    expect(err.errorClass).toBe('database_query_failed');
    expect(String(err.message)).not.toContain('PASSWORD-TEST-ONLY');
    await db.close();
  });

  it('does not reconnect after close', async () => {
    let connects = 0;
    const db = new MysqlSendDb(CONFIG, async () => {
      connects++;
      return new StandIn({ rows: [] });
    });
    await db.close();
    await expect(db.query(SETTINGS_SQL, [])).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(connects).toBe(0);
  });

  it('destroys a connection that opens after the send was aborted', async () => {
    let finish: (c: ConnectionLike) => void = () => undefined;
    const conn = new StandIn({ rows: [] });
    const db = new MysqlSendDb(
      CONFIG,
      () => new Promise<ConnectionLike>((resolve) => (finish = resolve))
    );
    const pending = db.query(SETTINGS_SQL, []).catch((e: unknown) => e);
    db.abort();
    finish(conn);
    expect(await pending).toBeInstanceOf(DatabaseUnavailable);
    expect(conn.destroyed).toBe(true);
    expect(conn.queries).toHaveLength(0);
  });
});

function deps(openDb: () => MysqlSendDb, budgetMs = 4000): { d: HelperDeps; lines: VerdictLine[] } {
  const lines: VerdictLine[] = [];
  const d: HelperDeps = {
    siteUrl: SITE,
    senderAddress: SENDER,
    budgetMs,
    maxMessageBytes: 262144,
    maxSessions: 4,
    openDb,
    spool: { send: async () => ({ kind: 'accepted' }) },
    fetch: globalThis.fetch,
    log: (line) => lines.push(line),
    counters: newCounters(),
  };
  return { d, lines };
}

const staffReset = async () => ({
  envelopeFrom: CALLER,
  rcpts: [STAFF],
  raw: Buffer.from(await build(resetMail())),
});

describe('handleMessage with the real per-send database seam', () => {
  it('answers 4xx with the connect class when the database cannot be reached', async () => {
    const { d, lines } = deps(
      () =>
        new MysqlSendDb(CONFIG, async () => {
          throw new Error('connect ETIMEDOUT 10.0.0.1:3306');
        })
    );
    const reply = await handleMessage(await staffReset(), d);
    expect(reply.code).toBe(451);
    expect(lines).toEqual([{ verdict: 'deferred', class: 'database_connect_failed' }]);
  });

  it('answers 4xx inside the time limit when the connection never opens', async () => {
    const { d, lines } = deps(
      () => new MysqlSendDb(CONFIG, () => new Promise<ConnectionLike>(() => undefined)),
      200
    );
    const started = Date.now();
    const reply = await handleMessage(await staffReset(), d);
    expect(reply.code).toBe(451);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(lines).toEqual([{ verdict: 'deferred', class: 'budget_exceeded' }]);
  });

  it('passes a staff reset when the staff row is read over one connection', async () => {
    const conn = new StandIn({ rows: [{ email: STAFF }] });
    let connects = 0;
    const { d, lines } = deps(
      () =>
        new MysqlSendDb(CONFIG, async () => {
          connects++;
          return conn;
        })
    );
    // The settings read returns no rows (no key set), so the pre-key path runs and reads the staff row.
    const reply = await handleMessage(await staffReset(), d);
    expect(reply.code).toBe(250);
    expect(connects).toBe(1);
    expect(conn.queries.map((q) => q.sql)).toEqual([SETTINGS_SQL, STAFF_SQL]);
    expect(lines).toEqual([{ verdict: 'forwarded', mode: 'spool' }]);
  });
});
