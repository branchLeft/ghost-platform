import { inArray, sql } from 'drizzle-orm';
import { QueryBuilder, mysqlTable, text as columnText, varchar } from 'drizzle-orm/mysql-core';

// The two reads this service makes of Ghost's database: the three Mailgun settings and the staff rows.
// Both are built with Drizzle's MySQL query builder (DB-1), so the SQL text is generated, never written here.
//
// One connection is opened per send, on first use, and closed when the send ends (or destroyed when the
// send's time limit fires). Only the two statements below can be run. Every failure becomes a
// DatabaseUnavailable that carries a class name; the driver's own message is never kept.
// TLS is on with rejectUnauthorized: false, the same setting Ghost's own database connection carries
// (render-core renders database__connection__ssl__rejectUnauthorized: false).

export interface Db {
  query(sql: string, params: readonly unknown[]): Promise<ReadonlyArray<Record<string, unknown>>>;
}

/** A Db scoped to one send: it can be closed at the end, or aborted when the time limit fires. */
export interface SendDb extends Db {
  close(): Promise<void>;
  abort(): void;
}

export type DatabaseErrorClass = 'database_connect_failed' | 'database_query_failed';

export class DatabaseUnavailable extends Error {
  readonly errorClass: DatabaseErrorClass;
  constructor(errorClass: DatabaseErrorClass) {
    super(errorClass);
    this.name = 'DatabaseUnavailable';
    this.errorClass = errorClass;
  }
}

const settings = mysqlTable('settings', {
  key: varchar('key', { length: 191 }).notNull(),
  value: columnText('value'),
});

const users = mysqlTable('users', {
  email: varchar('email', { length: 191 }),
});

const MAIL_SETTING_KEYS: readonly string[] = [
  'mailgun_api_key',
  'mailgun_domain',
  'mailgun_base_url',
];

const builder = new QueryBuilder();

/** Statement 1 of 2. Reads only the three keys this service uses; the keys are bound parameters. */
const settingsQuery = builder
  .select({ key: settings.key, value: settings.value })
  .from(settings)
  .where(inArray(settings.key, [...MAIL_SETTING_KEYS]))
  .toSQL();
export const SETTINGS_SQL: string = settingsQuery.sql;
const SETTINGS_PARAMS: readonly unknown[] = settingsQuery.params;

/** Statement 2 of 2, built per address. Any row is a staff member; the address is compared in lower case. */
export function staffQuery(address: string): {
  sql: string;
  params: unknown[];
} {
  return builder
    .select({ email: users.email })
    .from(users)
    .where(sql`LOWER(${users.email}) = ${address}`)
    .limit(1)
    .toSQL();
}

/** The statement text alone, with the address left out: the address is always a bound parameter. */
export const STAFF_SQL: string = staffQuery('').sql;

const ALLOWED_SQL = new Set<string>([SETTINGS_SQL, STAFF_SQL]);

export interface DbConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  connectTimeout: number;
}

/** The part of a mysql2 connection this service uses. The driver's own types are not imported. */
export interface ConnectionLike {
  query(sql: string, values: unknown[]): Promise<[unknown, unknown]>;
  end(): Promise<void>;
  destroy(): void;
}

export type Connect = (config: DbConfig) => Promise<ConnectionLike>;

/**
 * The real connection. mysql2 is loaded here, not at import, so a missing driver fails the send
 * (a connect failure, refused with a 4xx) rather than the whole process at start.
 * The specifier is a variable so the build does not need the driver's types to type-check.
 */
export const connectMysql: Connect = async (config) => {
  const specifier = 'mysql2/promise';
  const mysql = (await import(specifier)) as {
    createConnection(options: Record<string, unknown>): Promise<ConnectionLike>;
  };
  return mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    connectTimeout: config.connectTimeout,
    multipleStatements: false,
    ssl: { rejectUnauthorized: false },
  });
};

export class MysqlSendDb implements SendDb {
  private conn: ConnectionLike | null = null;
  private closed = false;

  constructor(
    private readonly config: DbConfig,
    private readonly connect: Connect
  ) {}

  async query(
    sql: string,
    params: readonly unknown[]
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    if (this.closed || !ALLOWED_SQL.has(sql))
      throw new DatabaseUnavailable('database_query_failed');
    if (this.conn === null) {
      try {
        this.conn = await this.connect(this.config);
      } catch {
        this.conn = null;
        throw new DatabaseUnavailable('database_connect_failed');
      }
      // The send was aborted while the connection was opening: do not keep it.
      if (this.closed) {
        this.conn.destroy();
        this.conn = null;
        throw new DatabaseUnavailable('database_connect_failed');
      }
    }
    try {
      const [rows] = await this.conn.query(sql, [...params]);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    } catch {
      throw new DatabaseUnavailable('database_query_failed');
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const conn = this.conn;
    this.conn = null;
    if (conn === null) return;
    try {
      await conn.end();
    } catch {
      conn.destroy();
    }
  }

  abort(): void {
    if (this.closed && this.conn === null) return;
    this.closed = true;
    const conn = this.conn;
    this.conn = null;
    conn?.destroy();
  }
}

/** Used when the caller has no database at all: every read fails, so every message is refused with a 4xx. */
export const unavailableDb: SendDb = {
  async query() {
    throw new DatabaseUnavailable('database_connect_failed');
  },
  async close() {},
  abort() {},
};

function text(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
  return s === '' ? null : s;
}

function asUnavailable(err: unknown): DatabaseUnavailable {
  if (err instanceof DatabaseUnavailable) return err;
  return new DatabaseUnavailable('database_query_failed');
}

export interface MailSettings {
  apiKey: string | null;
  domain: string | null;
  baseUrl: string | null;
}

export async function readMailSettings(db: Db): Promise<MailSettings> {
  let rows: ReadonlyArray<Record<string, unknown>>;
  try {
    rows = await db.query(SETTINGS_SQL, SETTINGS_PARAMS);
  } catch (err) {
    throw asUnavailable(err);
  }
  const byKey = new Map<string, string | null>();
  for (const row of rows) byKey.set(String(row.key), text(row.value));
  return {
    apiKey: byKey.get('mailgun_api_key') ?? null,
    domain: byKey.get('mailgun_domain') ?? null,
    baseUrl: byKey.get('mailgun_base_url') ?? null,
  };
}

/** `address` must already be lower-cased by checkRecipient. */
export async function isStaffAddress(db: Db, address: string): Promise<boolean> {
  let rows: ReadonlyArray<Record<string, unknown>>;
  try {
    const staff = staffQuery(address);
    rows = await db.query(staff.sql, staff.params);
  } catch (err) {
    throw asUnavailable(err);
  }
  return rows.some((r) => text(r.email)?.toLowerCase() === address);
}
