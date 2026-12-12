import { eq, sql } from 'drizzle-orm';
import { tenantRegister } from '../src/schema.js';
import type { Fixture } from './helpers.js';

/**
 * Removes a tenant's register row the way the database's owner would. The
 * register keeps a row's history, so the triggers and keys are switched off for
 * this one transaction and the row goes with its history.
 */
export async function removeRegisterRow(fixture: Fixture, tenantId: string): Promise<void> {
  await fixture.adminDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.delete(tenantRegister).where(eq(tenantRegister.tenantId, tenantId));
  });
}
