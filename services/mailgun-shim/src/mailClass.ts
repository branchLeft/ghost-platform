import { sql, type SQL } from 'drizzle-orm';
import { queueBatches } from './schema.js';

/** Transactional mail is waited on by a member; bulk is a newsletter. See mailClass.md. */
export type MailClass = 'transactional' | 'bulk';

/** The one rule that decides a queued message's class. See mailClass.md#the-rule. */
export function mailClassOf(emailId: string | null | undefined): MailClass {
  return typeof emailId === 'string' && emailId !== '' ? 'bulk' : 'transactional';
}

/** The same rule as a SQL sort key for `claimForDrain`. See mailClass.md#the-sort-key. */
export const MAIL_CLASS_RANK: SQL = sql`CASE WHEN ${queueBatches.emailId} IS NULL OR ${queueBatches.emailId} = '' THEN 0 ELSE 1 END`;
