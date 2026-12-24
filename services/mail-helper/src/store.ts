// The two reads this service makes of Ghost's database: the three Mailgun settings and the staff rows.
// The driver is injected. Any failure of the driver becomes DatabaseUnavailable, which the caller turns into a 4xx.

export interface Db {
  query(sql: string, params: readonly unknown[]): Promise<ReadonlyArray<Record<string, unknown>>>;
}

export class DatabaseUnavailable extends Error {
  constructor() {
    super('database unavailable');
    this.name = 'DatabaseUnavailable';
  }
}

/** Statement 1 of 2. Reads only the three keys this service uses. */
export const SETTINGS_SQL =
  "SELECT `key`, `value` FROM `settings` WHERE `key` IN ('mailgun_api_key', 'mailgun_domain', 'mailgun_base_url')";

/** Statement 2 of 2. Any row is a staff member; the address is compared in lower case. */
export const STAFF_SQL = 'SELECT `email` FROM `users` WHERE LOWER(`email`) = ? LIMIT 1';

export interface MailSettings {
  apiKey: string | null;
  domain: string | null;
  baseUrl: string | null;
}

/** Used until a MySQL driver is wired in: every read fails, so every message is refused with a 4xx. */
export const unavailableDb: Db = {
  async query() {
    throw new DatabaseUnavailable();
  },
};

function text(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
  return s === '' ? null : s;
}

export async function readMailSettings(db: Db): Promise<MailSettings> {
  let rows: ReadonlyArray<Record<string, unknown>>;
  try {
    rows = await db.query(SETTINGS_SQL, []);
  } catch {
    throw new DatabaseUnavailable();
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
    rows = await db.query(STAFF_SQL, [address]);
  } catch {
    throw new DatabaseUnavailable();
  }
  return rows.some((r) => text(r.email)?.toLowerCase() === address);
}
