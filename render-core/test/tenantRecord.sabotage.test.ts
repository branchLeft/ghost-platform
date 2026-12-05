/**
 * Sabotage for the tenant record: each test imports a copy of the real
 * validate.ts with one control removed (RED: a render given only a repository
 * name, or a record for a different tenant, is accepted) and then the real
 * module (GREEN: both are refused).
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { TenantDescriptor } from '../src/descriptor.js';
import { validate } from '../src/validate.js';
import { OTHER_TENANT_RECORD, TEST_ZONES, tenantDescriptor } from './fixtures.js';
import { cleanupSabotageTmp, importSabotaged } from './helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

type Validator = { validate: typeof validate };

async function sabotage(target: string, replacement: string): Promise<Validator> {
  return importSabotaged<Validator>('validate.ts', (source) => {
    if (!source.includes(target)) {
      throw new Error('sabotage target not found in validate.ts -- update the mutation');
    }
    return source.replace(target, replacement);
  });
}

// An unregistered slug: nothing but the two controls under test can refuse it.
const descriptor = (): TenantDescriptor => tenantDescriptor();
const repoOnly = { claimantRepo: 'branchLeft/ghost-tenant-anything' } as never;

describe('tenant record — source-mutation sabotage', () => {
  it('without the refusal, a render given only a repository name is accepted; the real module refuses it', async () => {
    const mutated = await sabotage("Object.hasOwn(options, 'claimantRepo')", 'false');
    // RED
    expect(() => mutated.validate(descriptor(), TEST_ZONES, repoOnly)).not.toThrow();
    // GREEN
    expect(() => validate(descriptor(), TEST_ZONES, repoOnly)).toThrow(
      /named by its portal database record/
    );
  });

  it("without the slug match, another tenant's record is accepted; the real module refuses it", async () => {
    const mutated = await sabotage(
      'record !== undefined && record.slug !== descriptor.slug',
      'false'
    );
    // RED
    expect(() =>
      mutated.validate(descriptor(), TEST_ZONES, { tenantRecord: OTHER_TENANT_RECORD })
    ).not.toThrow();
    // GREEN
    expect(() => validate(descriptor(), TEST_ZONES, { tenantRecord: OTHER_TENANT_RECORD })).toThrow(
      /not the slug of the tenant record/
    );
  });
});
