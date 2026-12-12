import type { ZitadelClient } from './client.js';
import type { Action } from './reconcile.js';

/** Finds the organisation of that name, or creates it: the one create-organisation
 * step. The reconciler uses it for the owner's, the prospects' and every tenant's
 * organisation, and the `attach` command for a customer's, so there is one way an
 * organisation is made. */
export async function ensureOrg(
  client: Pick<ZitadelClient, 'findOrg' | 'createOrg'>,
  name: string,
  record: (action: Action) => void,
  id?: string
): Promise<{ id: string }> {
  const existing = await client.findOrg(name);
  if (existing) {
    record({ kind: 'organisation', name, status: 'unchanged' });
    return existing;
  }
  const created = await client.createOrg(name, id);
  record({ kind: 'organisation', name, status: 'created' });
  return created;
}
