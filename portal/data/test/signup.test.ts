import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import {
  InvalidSignupError,
  InvalidTenantNameError,
  ProspectDb,
  SignupAlreadyOpenError,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
} from '../src/prospect/index.js';
import { PLACEMENT_RINGS, TENANT_TIERS } from '../src/tenantSettings.js';
import { createFixture, ORG_A, type Fixture } from './helpers.js';

// A sign-up makes the customer's record and reserves its site name, in one step
// the database decides. Every name here is a made-up placeholder. The sign-up
// reaches the database through `ProspectDb.signUp` as the front door's own role.

const TAKEN_ID = '82000000-0000-4000-8000-000000000001';

let fx: Fixture;
let prospect: ProspectDb;
let owner: OwnerDb;
let counter = 0;

/** A fresh sign-in subject, as the identity service would hand one over. */
const subjectOf = (): string => `subject-${(counter += 1)}-of-a-visitor`;

async function count(table: 'tenant_register' | 'account'): Promise<number> {
  const result = await fx.admin.query(`SELECT count(*)::int AS n FROM portal.${table}`);
  return Number((result.rows[0] as { n: number }).n);
}

async function rowOf(name: string): Promise<Record<string, unknown> | undefined> {
  const result = await fx.admin.query(
    'SELECT * FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  return result.rows[0] as Record<string, unknown> | undefined;
}

/** One statement as the front door's role, in a transaction that is always rolled back. */
async function asProspect(statement: string, values: unknown[] = []): Promise<void> {
  const client = await fx.prospect.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE portal_prospect');
    await client.query(statement, values);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Runs `work` and returns what it refused with; fails if it was accepted. */
async function refusedWith(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    return error as Error;
  }
  throw new Error('the sign-up was accepted');
}

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
  // The front door's role is given one function to call; until that grant is its
  // own change, the tests give it to the fixture the way that change will.
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
  await owner.registerTenant({
    tenantId: TAKEN_ID,
    zitadelOrgId: 'org-held-by-another',
    kind: 'REAL',
    tenantName: 'placeholder-one',
  });
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('a sign-up makes the record and reserves the name', () => {
  it('accepts an unregistered name and stores it normalised, as a real tenant with no place', async () => {
    const outcome = await prospect.signUp(subjectOf(), '  Placeholder-Fresh ');
    expect(outcome).toBe('created');
    const row = await rowOf('placeholder-fresh');
    expect(row).toBeDefined();
    expect(row?.['kind']).toBe('REAL');
    // Nothing the owner or the controller sets is set by a sign-up.
    for (const column of [
      'tier',
      'ring',
      'host',
      'slot',
      'limit_storage_mb',
      'limit_monthly_mail',
      'limit_memory_mb',
      'mail_domain',
      'mail_dkim_selector',
      'app_host_port',
      'app_host_uid',
      'state_folder',
      'media_folder',
      'media_bucket',
      'image_digest',
    ]) {
      expect(row?.[column], column).toBeNull();
    }
    expect(row?.['federation_enabled']).toBe(false);
  });

  it('holds a placeholder for the identity organisation, never anything the visitor sent', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'placeholder-org');
    const row = await rowOf('placeholder-org');
    const placeholder = String(row?.['zitadel_org_id']);
    expect(placeholder).toMatch(/^pending:[0-9a-f]{64}$/);
    expect(placeholder).not.toContain(subject);
    const account = await fx.admin.query(
      'SELECT identity_org_id FROM portal.account WHERE account_id = $1',
      [row?.['account_id']]
    );
    expect((account.rows[0] as { identity_org_id: string }).identity_org_id).toBe(placeholder);
  });

  it('keeps the name and a one-way key and no address, subject or other personal data', async () => {
    const subject = 'subject-with-an-address-ana@example.test';
    await prospect.signUp(subject, 'placeholder-data');
    const row = await rowOf('placeholder-data');
    const everything = JSON.stringify(row);
    expect(everything).not.toContain('ana@example.test');
    expect(everything).not.toContain(subject);
    const key = createHash('sha256').update(subject, 'utf8').digest('hex');
    expect(row?.['zitadel_org_id']).toBe(`pending:${key}`);
    const history = await fx.admin.query(
      'SELECT old_value, new_value, changed_by FROM portal.tenant_history WHERE tenant_id = $1',
      [row?.['tenant_id']]
    );
    expect(JSON.stringify(history.rows)).not.toContain('ana@example.test');
    const columns = await fx.admin.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'portal' AND table_name IN ('tenant_register', 'account')`
    );
    expect(columns.rows.map((r) => String((r as { column_name: string }).column_name))).not.toEqual(
      expect.arrayContaining(['verified_address', 'email', 'address', 'verified_subject'])
    );
  });

  it('labels its history with a fixed label, whatever the caller bound before it', async () => {
    const client = await fx.prospect.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_prospect');
      await client.query("SELECT set_config('portal.changed_by', 'forged-label', true)");
      await client.query('SELECT portal.accept_signup($1, $2)', [subjectOf(), 'placeholder-label']);
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    const row = await rowOf('placeholder-label');
    const history = await fx.admin.query(
      'SELECT DISTINCT changed_by FROM portal.tenant_history WHERE tenant_id = $1',
      [row?.['tenant_id']]
    );
    expect(history.rows).toEqual([{ changed_by: 'signup' }]);
  });

  it('does not let a subject that equals an existing organisation adopt that organisation', async () => {
    const before = await fx.admin.query(
      'SELECT tenant_id, zitadel_org_id FROM portal.tenant_register WHERE zitadel_org_id = $1',
      [ORG_A]
    );
    await prospect.signUp(ORG_A, 'placeholder-adopt');
    const row = await rowOf('placeholder-adopt');
    expect(row?.['zitadel_org_id']).not.toBe(ORG_A);
    const after = await fx.admin.query(
      'SELECT tenant_id, zitadel_org_id FROM portal.tenant_register WHERE zitadel_org_id = $1',
      [ORG_A]
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe('a name that is not free is refused and leaves no row', () => {
  async function refusedLeavesNothing(name: string, kind: new () => Error): Promise<Error> {
    const registers = await count('tenant_register');
    const accounts = await count('account');
    const refusal = await refusedWith(prospect.signUp(subjectOf(), name));
    expect(refusal).toBeInstanceOf(kind);
    expect(await count('tenant_register')).toBe(registers);
    expect(await count('account')).toBe(accounts);
    return refusal;
  }

  it('refuses a taken name in any case or padding, and says nothing of who holds it', async () => {
    for (const spelling of ['placeholder-one', 'PLACEHOLDER-ONE', ' Placeholder-One ']) {
      const refusal = await refusedLeavesNothing(spelling, TenantNameTakenError);
      expect(refusal.message).not.toContain('placeholder');
      expect(refusal.message).not.toContain(TAKEN_ID);
    }
  });

  it('refuses a name another sign-up reserved, whether or not its organisation exists yet', async () => {
    await prospect.signUp(subjectOf(), 'placeholder-held-by-visit');
    await refusedLeavesNothing('placeholder-held-by-visit', TenantNameTakenError);
  });

  const infrastructure = (
    JSON.parse(
      readFileSync(new URL('../../../registers/tenant-names.json', import.meta.url), 'utf8')
    ) as {
      names: { name: string }[];
    }
  ).names.map((entry) => entry.name);
  // A name under three letters cannot be a sign-up name at all, so it is refused as malformed.
  const reservable = infrastructure.filter((name) => name.length >= 3);

  it.each([
    ...reservable,
    'owner',
    'console',
    'frontdoor',
    'identity',
    'admin',
    'www',
    'mail',
    'api',
    'sites',
    'start',
    'status',
    'demo-tenant',
    'branchleft',
    'publicpress',
    // Names that would be a stack or a slot on a host.
    'app-t1',
    'app-t1-3',
    'db-t1',
    'ops1',
    'mx1',
  ])('refuses the reserved name %s', async (name) => {
    const refusal = await refusedLeavesNothing(name, TenantNameReservedError);
    expect(refusal.message).not.toContain(name);
  });

  it.each([
    ['a letter swapped for a digit', 'placeh0lder-one'],
    ['a digit one for an l', 'p1aceholder-one'],
    ['an i for an l', 'placehoider-one'],
    ['a hyphen moved', 'place-holderone'],
    ['a hyphen dropped', 'placeholderone'],
    ['rn for m', 'modern-news-first'],
  ])('refuses a look-alike of a held name: %s', async (_why, name) => {
    if (name === 'modern-news-first') {
      await prospect.signUp(subjectOf(), 'modem-news-first');
    }
    await refusedLeavesNothing(name, TenantNameLookalikeError);
  });

  it('refuses a look-alike of a reserved name', async () => {
    await refusedLeavesNothing('we-bsite', TenantNameReservedError);
    await refusedLeavesNothing('webs1te', TenantNameReservedError);
    await refusedLeavesNothing('c0nsole', TenantNameReservedError);
  });

  it('accepts a name that merely shares a prefix with a held one', async () => {
    await expect(prospect.signUp(subjectOf(), 'placeholder-one-more')).resolves.toBe('created');
  });
});

describe('the platform names are read from where the repository defines them', () => {
  // infra/hosts/projects.ts is a pinned copy of the estate's host table: every host and
  // every Hetzner project. A host added there and not reserved fails here. The inventory's
  // own file is in shared-infra, so its hyphenless spellings are listed beside it.
  const projectsSource = readFileSync(
    new URL('../../../infra/hosts/projects.ts', import.meta.url),
    'utf8'
  );
  const projects = [...projectsSource.matchAll(/project\('([a-z-]+)', \[([^\]]*)\]\)/g)];
  const hosts = projects.flatMap((m) =>
    [...(m[2] ?? '').matchAll(/'([a-z0-9-]+)'/g)].map((x) => x[1] ?? '')
  );
  const projectNames = projects.map((m) => m[1] ?? '');
  const inventory = ['edget', 'dbt1', 'appt1', 'micros1', 'edge1', 'db1', 'app1', 'ops1'];
  const products = ['ghost', 'nextcloud', 'publicpress', 'branchleft'];
  const sourced = [
    ...hosts,
    ...projectNames,
    ...inventory,
    ...PLACEMENT_RINGS,
    ...TENANT_TIERS.map((tier) => tier.toLowerCase()),
    ...products,
  ];

  it('reads the sources it claims to', () => {
    expect(hosts).toEqual(expect.arrayContaining(['edge-t', 'app-t1', 'db-t1', 'mx1', 'ops1']));
    expect(projectNames).toEqual(expect.arrayContaining(['mail', 'org', 'tenants', 'demos']));
    expect(PLACEMENT_RINGS.length).toBeGreaterThan(3);
  });

  it.each([...new Set(sourced)].filter((name) => name.length >= 3))(
    'refuses %s, without its hyphens, and with a slot number',
    async (name) => {
      const registers = await count('tenant_register');
      for (const spelling of [name, name.replaceAll('-', ''), `${name}-3`, name.toUpperCase()]) {
        const refusal = await refusedWith(prospect.signUp(subjectOf(), spelling));
        expect(refusal, spelling).toBeInstanceOf(TenantNameReservedError);
      }
      expect(await count('tenant_register')).toBe(registers);
    }
  );

  it.each(['edget', 'edge-t', 'slot-0', 'entry', 'professional', 'ghost', 'nextcloud'])(
    'refuses %s, named in review',
    async (name) => {
      await expect(prospect.signUp(subjectOf(), name)).rejects.toThrow(TenantNameReservedError);
    }
  );
});

describe('a malformed name is refused before and by the database', () => {
  it.each([
    'ab',
    'a'.repeat(27),
    '-placeholder',
    'placeholder-',
    'place--holder',
    '1placeholder',
    'place_holder',
    'place holder',
    'placeholder.example',
    '../placeholder',
    "placeholder'; DROP TABLE portal.tenant_register; --",
    // Look-alike letters from other scripts and widths, and the Kelvin sign.
    'аpple-news',
    'ｐlaceholder',
    'Kelvin-news',
    'place​holder',
    '',
  ])('refuses %j in the data layer and leaves no row', async (name) => {
    const registers = await count('tenant_register');
    const refusal = await refusedWith(prospect.signUp(subjectOf(), name));
    expect(refusal).toBeInstanceOf(InvalidTenantNameError);
    if (name !== '') expect(refusal.message).not.toContain(name);
    expect(await count('tenant_register')).toBe(registers);
  });

  it.each([
    'Placeholder-Upper',
    ' placeholder-pad',
    'ab',
    'place--holder',
    'аpple-news',
    'ｐlaceholder',
    'Kelvin-news',
    "placeholder'; DROP TABLE portal.tenant_register; --",
  ])('is refused by the function itself when %j skips the data layer', async (name) => {
    const registers = await count('tenant_register');
    const refusal = await refusedWith(
      fx.admin.query('SELECT portal.accept_signup($1, $2)', [subjectOf(), name])
    );
    expect((refusal as { constraint?: string }).constraint).toBe('signup_name_shape');
    expect(await count('tenant_register')).toBe(registers);
  });

  it('refuses a subject that is empty or absurdly long', async () => {
    for (const subject of ['', ' ', 'x'.repeat(300)]) {
      await expect(prospect.signUp(subject, 'placeholder-subject')).rejects.toThrow(
        InvalidSignupError
      );
    }
    const refusal = await refusedWith(
      fx.admin.query('SELECT portal.accept_signup($1, $2)', ['', 'placeholder-subject'])
    );
    expect((refusal as { constraint?: string }).constraint).toBe('signup_subject_known');
    expect(await rowOf('placeholder-subject')).toBeUndefined();
  });
});

describe('a repeat of the same sign-up makes one row', () => {
  it('answers a second and third try with the same row', async () => {
    const subject = subjectOf();
    const registers = await count('tenant_register');
    const accounts = await count('account');
    expect(await prospect.signUp(subject, 'placeholder-repeat')).toBe('created');
    expect(await prospect.signUp(subject, 'placeholder-repeat')).toBe('repeat');
    expect(await prospect.signUp(subject, ' PLACEHOLDER-Repeat ')).toBe('repeat');
    expect(await count('tenant_register')).toBe(registers + 1);
    expect(await count('account')).toBe(accounts + 1);
  });

  it('gives one row when the same sign-up arrives five times at once', async () => {
    const subject = subjectOf();
    const registers = await count('tenant_register');
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => prospect.signUp(subject, 'placeholder-burst'))
    );
    expect(outcomes.filter((o) => o === 'created')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'repeat')).toHaveLength(4);
    expect(await count('tenant_register')).toBe(registers + 1);
  });

  it('holds one open sign-up per identity: a second name from the same subject is refused', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'placeholder-first-pick');
    const registers = await count('tenant_register');
    await expect(prospect.signUp(subject, 'placeholder-second-pick')).rejects.toThrow(
      SignupAlreadyOpenError
    );
    expect(await count('tenant_register')).toBe(registers);
    expect(await rowOf('placeholder-second-pick')).toBeUndefined();
  });
});

describe('two sign-ups racing for one name give one winner', () => {
  it('lets one of twelve distinct visitors have the same name', async () => {
    const registers = await count('tenant_register');
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => prospect.signUp(subjectOf(), 'placeholder-race'))
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(11);
    for (const r of lost)
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(TenantNameTakenError);
    expect(await count('tenant_register')).toBe(registers + 1);
  });

  it('lets one of the look-alike spellings of a name win, whichever arrives', async () => {
    const spellings = [
      'placeholder-twin',
      'placeh0lder-twin',
      'p1aceholder-twin',
      'placeholdertwin',
      'place-holder-twin',
      'placehoider-twin',
      'p-laceholder-twin',
      'placeholder-tw1n',
    ];
    const registers = await count('tenant_register');
    const results = await Promise.allSettled(spellings.map((s) => prospect.signUp(subjectOf(), s)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count('tenant_register')).toBe(registers + 1);
  });
});

describe('a name is never given back', () => {
  it('holds the name of a sign-up whose organisation never arrived', async () => {
    await prospect.signUp(subjectOf(), 'placeholder-abandoned');
    await expect(prospect.signUp(subjectOf(), 'placeholder-abandoned')).rejects.toThrow(
      TenantNameTakenError
    );
  });

  it('holds the name of a tenant that has left its place', async () => {
    await prospect.signUp(subjectOf(), 'placeholder-departed');
    await fx.admin.query(
      `UPDATE portal.tenant_register
          SET host = NULL, slot = NULL, ring = NULL
        WHERE tenant_name = 'placeholder-departed'`
    );
    await expect(prospect.signUp(subjectOf(), 'placeholder-departed')).rejects.toThrow(
      TenantNameTakenError
    );
  });

  it('holds the name against the look-alike of a departed tenant as well', async () => {
    await expect(prospect.signUp(subjectOf(), 'placeh0lder-departed')).rejects.toThrow(
      TenantNameLookalikeError
    );
  });

  it('is kept because no role the portal uses can delete a register row', async () => {
    const result = await fx.admin.query(
      `SELECT r.rolname, has_table_privilege(r.rolname, 'portal.tenant_register', 'DELETE') AS may
         FROM pg_roles r
        WHERE r.rolname IN ('portal_owner', 'portal_tenant', 'portal_prospect', 'portal_controller',
                            'portal_provisioner', 'portal_documents_reader',
                            'portal_identity_attacher')`
    );
    expect(result.rows.length).toBe(7);
    for (const row of result.rows as { rolname: string; may: boolean }[]) {
      expect(row.may, row.rolname).toBe(false);
    }
  });
});

describe('what the visitor-facing role can reach', () => {
  it('holds nothing on the register or the accounts: it can only call the one function', async () => {
    for (const statement of [
      'SELECT 1 FROM portal.tenant_register',
      'SELECT 1 FROM portal.account',
      "INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id) VALUES (gen_random_uuid(), 'x', 'REAL', gen_random_uuid())",
      "UPDATE portal.tenant_register SET host = 'app-t1', slot = 9",
      "UPDATE portal.tenant_register SET tier = 'ESSENTIAL'",
      'DELETE FROM portal.tenant_register',
    ]) {
      const refusal = await refusedWith(asProspect(statement));
      expect((refusal as { code?: string }).code, statement).toBe('42501');
    }
  });

  it('takes a subject and a name and nothing else', async () => {
    const result = await fx.admin.query(
      `SELECT pronargs, prosecdef FROM pg_proc WHERE oid = 'portal.accept_signup(text, text)'::regprocedure`
    );
    expect(result.rows).toEqual([{ pronargs: 2, prosecdef: true }]);
  });

  it('cannot be made to place, tier or point a tenant at an organisation through its arguments', async () => {
    // A name that tries to carry a second statement or a column value is a malformed name.
    const hostile = ["placeholder', host => 'app-t1", 'placeholder;tier=ESSENTIAL'];
    for (const name of hostile) {
      await expect(prospect.signUp(subjectOf(), name)).rejects.toThrow(InvalidTenantNameError);
    }
    const placed = await fx.admin.query(
      `SELECT count(*)::int AS n FROM portal.tenant_register
        WHERE kind = 'REAL' AND tenant_name LIKE 'placeholder-%' AND (host IS NOT NULL OR tier IS NOT NULL
              OR zitadel_org_id NOT LIKE 'pending:%') AND tenant_id <> '${TAKEN_ID}'`
    );
    expect((placed.rows[0] as { n: number }).n).toBe(0);
  });

  it('can still be used by the owner role afterwards: the register is unchanged in shape', async () => {
    const tenants = await owner.listTenants();
    expect(tenants.length).toBeGreaterThan(3);
    await expect(
      owner.run((tx) => tx.execute(sql`SELECT 1 FROM portal.tenant_register LIMIT 1`))
    ).resolves.toBeDefined();
  });
});
