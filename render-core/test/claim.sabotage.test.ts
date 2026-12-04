/**
 * Sabotage for the registered-name claim in `validateSlugAvailability`: each
 * test imports a copy of the real naming.ts with the claim mechanism removed
 * (RED: a duplicate of tenant zero, or a demo slugged `blog`, is accepted)
 * and then the real module (GREEN: both are refused).
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { Slug } from '../src/brand.js';
import { validateSlugAvailability } from '../src/naming.js';
import { OTHER_TENANT_RECORD } from './fixtures.js';
import { cleanupSabotageTmp, importSabotaged } from './helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const OTHER = { kind: 'tenant', record: OTHER_TENANT_RECORD } as const;
const blog = 'blog' as Slug;

type Naming = { validateSlugAvailability: typeof validateSlugAvailability };

async function sabotage(target: string, replacement: string): Promise<Naming> {
  return importSabotaged<Naming>('naming.ts', (source) => {
    if (!source.includes(target)) {
      throw new Error('sabotage target not found in naming.ts -- update the mutation');
    }
    return source.replace(target, replacement);
  });
}

describe('registered-name claim — source-mutation sabotage', () => {
  it('without the ownership test a duplicate of tenant zero and a demo are accepted; the real module refuses both', async () => {
    const naming = await sabotage('if (!owns) {', 'if (false) {');
    // RED
    expect(() => naming.validateSlugAvailability(blog, OTHER)).not.toThrow();
    expect(() => naming.validateSlugAvailability(blog, { kind: 'demo' })).not.toThrow();
    // GREEN
    expect(() => validateSlugAvailability(blog, OTHER)).toThrow(/registered tenant name/);
    expect(() => validateSlugAvailability(blog, { kind: 'demo' })).toThrow(
      /registered tenant name/
    );
  });

  it('if an absent record counted as a match, a run with no record is accepted; the real module refuses it', async () => {
    const naming = await sabotage(
      'claimant.record !== undefined && claimant.record.slug === slug;',
      '(claimant.record?.slug ?? slug) === slug;'
    );
    // RED
    expect(() =>
      naming.validateSlugAvailability(blog, { kind: 'tenant', record: undefined })
    ).not.toThrow();
    // GREEN
    expect(() => validateSlugAvailability(blog, { kind: 'tenant', record: undefined })).toThrow(
      /registered tenant name/
    );
  });
});
