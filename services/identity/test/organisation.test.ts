import { describe, expect, it, vi } from 'vitest';
import { ensureOrg } from '../src/organisation.js';
import type { Action } from '../src/reconcile.js';

describe('ensureOrg', () => {
  it('reuses an organisation that already exists and records it unchanged, without creating one', async () => {
    const findOrg = vi.fn(async () => ({ id: 'org-existing' }));
    const createOrg = vi.fn(async () => ({ id: 'org-new' }));
    const actions: Action[] = [];

    const org = await ensureOrg({ findOrg, createOrg }, 'Owner Org', (action) =>
      actions.push(action),
    );

    expect(org).toEqual({ id: 'org-existing' });
    expect(createOrg).not.toHaveBeenCalled();
    expect(actions).toEqual([
      { kind: 'organisation', name: 'Owner Org', status: 'unchanged' },
    ]);
  });
});
