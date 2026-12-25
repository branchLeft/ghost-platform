import { describe, expect, it } from 'vitest';
import { databaseNameOf } from '../../src/dbEntryHost.js';
import { buildSteps } from '../../src/plan.js';
import type { RegisterEntry } from '../../src/index.js';

const ENTRY: RegisterEntry = {
  tenantId: 'TENANT_ID_PLACEHOLDER',
  mediaFolder: 'MEDIA_FOLDER_PLACEHOLDER',
  stateFolder: 'STATE_FOLDER_PLACEHOLDER',
  mediaBucket: 'BUCKET_PLACEHOLDER',
  appHostSlot: 'app-t1-7',
  slug: 'the-herald',
  hostnames: ['host-one.example.invalid'],
};

function stepInputs(entry: RegisterEntry, id: string): Record<string, unknown> {
  const step = buildSteps(entry).find((s) => s.id === id);
  if (step === undefined) throw new Error(`no step ${id}`);
  return step.inputs;
}

describe('enrol-backups keys the tenant by its slot name', () => {
  it('keeps today’s inputs for a tenant with no name, and for one whose name is its slot', () => {
    const { slug: _slug, ...noName } = ENTRY;
    expect(stepInputs(noName, 'enrol-backups')).not.toHaveProperty('tenantSlug');
    const sameName = { ...ENTRY, slug: 'app-t1-7' };
    expect(stepInputs(sameName, 'enrol-backups')['tenantSlug']).toBe('app-t1-7');
    expect(stepInputs(ENTRY, 'enrol-backups')['tenantSlug']).toBe('app-t1-7');
    expect(databaseNameOf('app-t1-7')).toBe(
      databaseNameOf(stepInputs(ENTRY, 'create-database')['slot'] as string)
    );
  });
});
