import { sql } from 'drizzle-orm';
import type { Tx } from '../db.js';
import { ADMIN_THEMES, adminTheme } from '../schema.js';

/** The colour theme an admin account chose for the owner console. */
export type AdminTheme = (typeof ADMIN_THEMES)[number];

/** The theme an account sees before it has chosen one. */
export const DEFAULT_ADMIN_THEME: AdminTheme = 'light';

/** A sign-in subject is kept whole; the table refuses an empty one. */
const SUBJECT_MAX = 255;

/** A subject or theme that is not kept: names the field only, never its value. */
export class InvalidAdminThemeError extends Error {
  constructor(readonly field: string) {
    super(`an admin theme is refused: ${field}`);
    this.name = 'InvalidAdminThemeError';
  }
}

/** Checks a sign-in subject before it is read or written. */
export function parseAdminSubject(subject: unknown): string {
  if (typeof subject !== 'string' || subject.length === 0 || subject.length > SUBJECT_MAX) {
    throw new InvalidAdminThemeError('subject');
  }
  return subject;
}

/** Checks a posted theme: only the two themes are kept. */
export function parseAdminTheme(value: unknown): AdminTheme {
  if (typeof value === 'string' && (ADMIN_THEMES as readonly string[]).includes(value)) {
    return value as AdminTheme;
  }
  throw new InvalidAdminThemeError('theme');
}

/** The account's saved theme, or the default when it has never chosen one. */
export async function adminThemeOfIn(tx: Tx, subject: string): Promise<AdminTheme> {
  const rows = await tx
    .select({ theme: adminTheme.theme })
    .from(adminTheme)
    .where(sql`${adminTheme.subject} = ${parseAdminSubject(subject)}`)
    .limit(1);
  const saved = rows[0]?.theme;
  return saved === undefined ? DEFAULT_ADMIN_THEME : parseAdminTheme(saved);
}

/** Saves the account's theme: one row per account, replaced on each choice. */
export async function setAdminThemeIn(tx: Tx, subject: string, theme: AdminTheme): Promise<void> {
  const values = { subject: parseAdminSubject(subject), theme: parseAdminTheme(theme) };
  await tx
    .insert(adminTheme)
    .values(values)
    .onConflictDoUpdate({
      target: adminTheme.subject,
      set: { theme: values.theme, setAt: sql`clock_timestamp()` },
    });
}
