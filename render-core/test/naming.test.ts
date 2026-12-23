import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Slug } from '../src/brand.js';
import { FieldValidationError } from '../src/brand.js';
import type { Port } from '../src/brand.js';
import {
  MAX_TENANT_SLUG_LENGTH,
  RESERVED_STACK_NAMES,
  TENANT_NAME_REGISTER,
  adaptersVolumeName,
  composeUnitName,
  contentVolumeName,
  databaseAndUserName,
  imageEnvPath,
  metricsVolumeName,
  secretsEnvPath,
  sqlIdentifier,
  stackDirectory,
  stackName,
  validateDatabaseIdentity,
  validateSlugAvailability,
} from '../src/naming.js';
import { MAIL_SPOOL_STACK, TENANT_MAIL_SPOOL_STACK } from '../src/spool.js';
import { render } from '../src/render.js';
import { validate, validateTenantStack } from '../src/validate.js';
import {
  OTHER_TENANT_RECORD,
  TEST_ZONES,
  TENANT_ZERO_RECORD,
  demoDescriptor,
  tenantDescriptor,
} from './fixtures.js';

const slug = 'my-tenant' as Slug;

describe('naming.ts', () => {
  it('sqlIdentifier replaces every hyphen with an underscore', () => {
    expect(sqlIdentifier(slug)).toBe('my_tenant');
  });

  it('databaseAndUserName prefixes the sql identifier', () => {
    expect(databaseAndUserName(slug)).toBe('ghost_my_tenant');
  });

  it('stackName is the slug itself', () => {
    expect(stackName(slug)).toBe('my-tenant');
  });

  it('stackDirectory is under /opt/branchleft', () => {
    expect(stackDirectory(slug)).toBe('/opt/branchleft/my-tenant');
  });

  it('composeUnitName is the systemd instance name', () => {
    expect(composeUnitName(slug)).toBe('branchleft-compose@my-tenant.service');
  });

  it('secretsEnvPath and imageEnvPath are distinct files under /etc/branchleft', () => {
    expect(secretsEnvPath(slug)).toBe('/etc/branchleft/my-tenant.env');
    expect(imageEnvPath(slug)).toBe('/etc/branchleft/my-tenant.image.env');
    expect(secretsEnvPath(slug)).not.toBe(imageEnvPath(slug));
  });

  it('content and adapters volumes are distinct, derived from the slug alone', () => {
    expect(contentVolumeName(slug)).toBe('ghost-my-tenant-content');
    expect(adaptersVolumeName(slug)).toBe('ghost-my-tenant-adapters');
    expect(contentVolumeName(slug)).not.toBe(adaptersVolumeName(slug));
  });

  it('the metrics volume is a third, slug-scoped name distinct from the other two', () => {
    expect(metricsVolumeName(slug)).toBe('ghost-my-tenant-metrics');
    expect(metricsVolumeName(slug)).not.toBe(contentVolumeName(slug));
    expect(metricsVolumeName(slug)).not.toBe(adaptersVolumeName(slug));
    expect(metricsVolumeName('other-tenant' as Slug)).not.toBe(metricsVolumeName(slug));
  });

  describe('validateSlugAvailability()', () => {
    it('accepts a non-reserved, short-enough slug (control case)', () => {
      expect(() => validateSlugAvailability(slug)).not.toThrow();
    });

    it.each(RESERVED_STACK_NAMES)('SABOTAGE — rejects the reserved name "%s"', (reserved) => {
      // RED: a reserved stack name must never validate as a tenant slug.
      expect(() => validateSlugAvailability(reserved as Slug)).toThrow(FieldValidationError);
      expect(() => validateSlugAvailability(reserved as Slug)).toThrow(/is reserved/);
      // GREEN: a slug that merely contains a reserved name is unaffected.
      expect(() => validateSlugAvailability(`${reserved}-2` as Slug)).not.toThrow();
    });

    it("SABOTAGE — rejects a slug too long for MySQL's 32-character account limit", () => {
      const tooLong = 'a'.repeat(MAX_TENANT_SLUG_LENGTH + 1) as Slug;
      const justRight = 'a'.repeat(MAX_TENANT_SLUG_LENGTH) as Slug;
      expect(() => validateSlugAvailability(tooLong)).toThrow(/at most/);
      expect(() => validateSlugAvailability(justRight)).not.toThrow();
    });
  });

  describe('validateDatabaseIdentity()', () => {
    const expected = databaseAndUserName(slug);

    it('accepts the slug-derived name and user', () => {
      expect(() =>
        validateDatabaseIdentity(slug, {
          kind: 'mysql',
          host: 'db1',
          port: 3306 as Port,
          name: expected,
          user: expected,
        })
      ).not.toThrow();
    });

    it('SABOTAGE — a foreign database name must never validate: red then green', () => {
      const foreign = {
        kind: 'mysql' as const,
        host: 'db1',
        port: 3306 as Port,
        name: 'ghost_someone_else',
        user: expected,
      };
      // RED: the same isolation hole `validateMediaBucket` closes for the
      // bucket, carried onto the database name by review.
      expect(() => validateDatabaseIdentity(slug, foreign)).toThrow(FieldValidationError);
      expect(() => validateDatabaseIdentity(slug, foreign)).toThrow(/must be "ghost_my_tenant"/);
      // GREEN: the slug's own name still validates.
      expect(() => validateDatabaseIdentity(slug, { ...foreign, name: expected })).not.toThrow();
    });

    it('SABOTAGE — a foreign database user must never validate: red then green', () => {
      const foreign = {
        kind: 'mysql' as const,
        host: 'db1',
        port: 3306 as Port,
        name: expected,
        user: 'ghost_someone_else',
      };
      expect(() => validateDatabaseIdentity(slug, foreign)).toThrow(FieldValidationError);
      expect(() => validateDatabaseIdentity(slug, { ...foreign, user: expected })).not.toThrow();
    });
  });
});

const TENANT_ZERO = { kind: 'tenant', record: TENANT_ZERO_RECORD } as const;
// Another tenant's record: its own id and slug.
const OTHER = { kind: 'tenant', record: OTHER_TENANT_RECORD } as const;

function blogDescriptor() {
  const base = tenantDescriptor();
  return {
    ...base,
    slug: 'blog' as Slug,
    database: { ...base.database, name: 'ghost_blog', user: 'ghost_blog' },
    media: { ...base.media, bucket: 'branchleft-media-blog' },
  } as typeof base;
}

describe('the reserved list and tenant zero', () => {
  const EXPECTED_RESERVED = [
    'website',
    'edge',
    'db',
    'monitoring',
    'nextcloud1',
    'mail-spool',
    'tenant-mail-spool',
    'publicpress-website',
    'activitypub',
  ];

  it('is exactly the expected names, with no tenant-zero slug in it', () => {
    expect([...RESERVED_STACK_NAMES].sort()).toEqual([...EXPECTED_RESERVED].sort());
    expect(RESERVED_STACK_NAMES).not.toContain('blog');
  });

  it('accepts the tenant-zero slug "blog" when no claimant is named (control case)', () => {
    expect(() => validateSlugAvailability('blog' as Slug)).not.toThrow();
  });

  it("validates and renders tenant zero's descriptor from tenant zero's own record", () => {
    const validated = validate(blogDescriptor(), TEST_ZONES, { tenantRecord: TENANT_ZERO_RECORD });
    const artefacts = render(validated, TEST_ZONES);
    expect(artefacts).toHaveLength(7);
    expect(artefacts.some((a) => a.content.includes('ghost-blog-content'))).toBe(true);
  });

  it.each(EXPECTED_RESERVED)('still refuses "%s" in validate() and render()', (reserved) => {
    const base = tenantDescriptor();
    const sql = reserved.replaceAll('-', '_');
    const bad = {
      ...base,
      slug: reserved as Slug,
      database: { ...base.database, name: `ghost_${sql}`, user: `ghost_${sql}` },
      media: { ...base.media, bucket: `branchleft-media-${reserved}` },
    } as typeof base;
    expect(() => validate(bad, TEST_ZONES)).toThrow(/is reserved/);
    expect(() => render(bad, TEST_ZONES)).toThrow(/is reserved/);
  });

  it("holds the spool's own stack name, so the two cannot disagree", () => {
    expect(RESERVED_STACK_NAMES).toContain(MAIL_SPOOL_STACK);
  });

  it("holds the customers' spool stack name, so no tenant can take it", () => {
    expect(RESERVED_STACK_NAMES).toContain(TENANT_MAIL_SPOOL_STACK);
    expect(() => validateSlugAvailability(TENANT_MAIL_SPOOL_STACK as Slug)).toThrow(/reserved/);
  });
});

describe('registered tenant names and the claimant', () => {
  it('refuses a registered tenant name to a demo', () => {
    expect(() => validateSlugAvailability('blog' as Slug, { kind: 'demo' })).toThrow(
      FieldValidationError
    );
    expect(() => validateSlugAvailability('blog' as Slug, { kind: 'demo' })).toThrow(
      /registered tenant name/
    );
  });

  it('refuses a registered tenant name to another tenant record, or none', () => {
    expect(() => validateSlugAvailability('blog' as Slug, OTHER)).toThrow(/registered tenant name/);
    expect(() =>
      validateSlugAvailability('blog' as Slug, { kind: 'tenant', record: undefined })
    ).toThrow(/registered tenant name/);
  });

  it("accepts a registered tenant name for that name's own record", () => {
    expect(() => validateSlugAvailability('blog' as Slug, TENANT_ZERO)).not.toThrow();
  });

  it('control: an unregistered slug is accepted for a demo and for any tenant record', () => {
    expect(() => validateSlugAvailability('demo-1' as Slug, { kind: 'demo' })).not.toThrow();
    expect(() => validateSlugAvailability('demo-1' as Slug, OTHER)).not.toThrow();
  });

  it('control: infrastructure names are refused to every claimant, including tenant zero', () => {
    for (const claimant of [{ kind: 'demo' }, TENANT_ZERO] as const) {
      expect(() => validateSlugAvailability('website' as Slug, claimant)).toThrow(/is reserved/);
    }
  });

  it('validate() refuses a demo descriptor slugged "blog" (the broker path)', () => {
    const demo = { ...demoDescriptor(), slug: 'blog' as Slug };
    expect(() => validate(demo, TEST_ZONES)).toThrow(/registered tenant name/);
    // Control: the same descriptor under an unregistered slug validates.
    expect(() => validate(demoDescriptor(), TEST_ZONES)).not.toThrow();
  });

  it("validate() and validateTenantStack() refuse tenant zero with no record, and with another tenant's", () => {
    expect(() => validate(blogDescriptor(), TEST_ZONES)).toThrow(/registered tenant name/);
    expect(() =>
      validate(blogDescriptor(), TEST_ZONES, { tenantRecord: OTHER_TENANT_RECORD })
    ).toThrow(/not the slug of the tenant record/);
    const stack: Record<string, unknown> = { ...blogDescriptor() };
    delete stack['ownerEmail'];
    expect(() =>
      validateTenantStack(stack as never, TEST_ZONES, { tenantRecord: OTHER_TENANT_RECORD })
    ).toThrow(/not the slug of the tenant record/);
    expect(() =>
      validateTenantStack(stack as never, TEST_ZONES, { tenantRecord: TENANT_ZERO_RECORD })
    ).not.toThrow();
  });

  it('a render given only a repository name is refused, for tenant zero and for any other tenant', () => {
    const repoOnly = { claimantRepo: 'branchLeft/ghost-tenant-blog' } as never;
    expect(() => validate(blogDescriptor(), TEST_ZONES, repoOnly)).toThrow(
      /named by its portal database record/
    );
    expect(() => validate(tenantDescriptor(), TEST_ZONES, repoOnly)).toThrow(
      /named by its portal database record/
    );
    // Control: the same descriptor with its record is accepted.
    expect(() =>
      validate(blogDescriptor(), TEST_ZONES, { tenantRecord: TENANT_ZERO_RECORD })
    ).not.toThrow();
  });

  it('refuses a record whose id is not a UUID or whose slug is not a slug', () => {
    for (const bad of [
      { tenantId: 'branchLeft/ghost-tenant-blog', slug: 'blog' },
      { tenantId: TENANT_ZERO_RECORD.tenantId, slug: 'Not A Slug' },
    ]) {
      expect(() => validate(blogDescriptor(), TEST_ZONES, { tenantRecord: bad as never })).toThrow(
        FieldValidationError
      );
    }
  });

  it("renders tenant zero's descriptor identically from its record and from the same record read again", () => {
    const once = render(
      validate(blogDescriptor(), TEST_ZONES, { tenantRecord: TENANT_ZERO_RECORD }),
      TEST_ZONES
    );
    const again = render(
      validate(blogDescriptor(), TEST_ZONES, {
        tenantRecord: { ...TENANT_ZERO_RECORD },
      }),
      TEST_ZONES
    );
    expect(again).toEqual(once);
  });
});

describe('agreement with registers/tenant-names.json', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '../..');
  const register = JSON.parse(
    readFileSync(join(repoRoot, 'registers/tenant-names.json'), 'utf-8')
  ) as { names: { name: string; kind: string; repo?: string }[] };

  it('holds every name of the register file, with the same kind and repo', () => {
    expect(TENANT_NAME_REGISTER.map((entry) => ({ ...entry }))).toEqual(register.names);
  });

  it('reserves exactly the infrastructure entries', () => {
    const infrastructure = register.names.filter((entry) => entry.kind === 'infrastructure');
    expect([...RESERVED_STACK_NAMES]).toEqual(infrastructure.map((entry) => entry.name));
  });

  it("carries the same generated block as infra/tenant's naming.ts", () => {
    const block = (path: string): string => {
      const text = readFileSync(join(repoRoot, path), 'utf-8');
      const start = text.indexOf('// BEGIN GENERATED FROM registers/tenant-names.json');
      const end = text.indexOf('// END GENERATED FROM registers/tenant-names.json');
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return text.slice(start, end);
    };
    expect(block('render-core/src/naming.ts')).toBe(block('infra/tenant/naming.ts'));
  });
});
