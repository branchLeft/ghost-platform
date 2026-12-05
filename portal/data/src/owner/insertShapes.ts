import { text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { portal } from '../schema.js';

// The owner role holds INSERT on the approvals by column (the manifest's column
// grant): the four data columns, and not `recorded_at` or `recorded_by_login`,
// which the database fills from their defaults so no writer can set who
// recorded an approval or when. An INSERT that names a column the role has no
// privilege on is refused, including one that writes the column's DEFAULT, as
// the ORM does for every column an insert leaves out. So the owner inserts
// through this shape, which carries the granted columns and no other.
//
// It is not the schema: the migrations come from `../schema.js` alone.

/** `portal.approval` as the owner role may write it: every column but the two the database sets. */
export const approvalInsert = portal.table('approval', {
  approvalId: uuid('approval_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
  scopes: text('scopes').array().notNull(),
});
