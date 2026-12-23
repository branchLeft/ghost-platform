import type { ZitadelClient } from './client.js';
import type { Action } from './reconcile.js';

/** Finds the organisation of that name, or creates it: the one create-organisation
 * step, for the owner's, the prospects' and every listed tenant's organisation. */
export async function ensureOrg(
  client: Pick<ZitadelClient, 'findOrg' | 'createOrg'>,
  name: string,
  record: (action: Action) => void
): Promise<{ id: string }> {
  const existing = await client.findOrg(name);
  if (existing) {
    record({ kind: 'organisation', name, status: 'unchanged' });
    return existing;
  }
  const created = await client.createOrg(name);
  record({ kind: 'organisation', name, status: 'created' });
  return created;
}
