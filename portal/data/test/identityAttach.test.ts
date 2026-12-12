import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityAttacherDb, OrganisationRefusedError } from '../src/identityAttacher/index.js';
import { OwnerDb } from '../src/owner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';

// The identity attach step's database side: one role with no table privilege, two definer
// functions. `signups_awaiting_organisation` lists the sign-ups an approved, placed customer
// has made that still wait for an organisation; `attach_organisation` records the one made,
// once, and never for a departed tenant. Every name here is a made-up placeholder.

const ONBOARDING = ['setup', 'web-address', 'first-deploy'];

let fx: Fixture;
let prospect: ProspectDb;
let owner: OwnerDb;
let attacher: IdentityAttacherDb;
let counter = 0;
let slot = 0;

const subjectOf = (): string => `attach-subject-${(counter += 1)}-of-a-visitor`;
const keyOf = (subject: string): string =>
  createHash('sha256').update(subject, 'utf8').digest('hex');

interface Made {
  name: string;
  subject: string;
  tenantId: string;
  accountId: string;
}

async function signUp(name: string): Promise<Made> {
  const subject = subjectOf();
  await prospect.signUp(subject, name);
  const found = await fx.admin.query(
    'SELECT tenant_id, account_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  const row = found.rows[0] as { tenant_id: string; account_id: string };
  return { name, subject, tenantId: row.tenant_id, accountId: row.account_id };
}

async function place(tenantId: string): Promise<void> {
  slot += 1;
  await owner.setPlacement(tenantId, { ring: 'entry', host: 'app-t1', slot }, 'attach-test');
}

async function approve(tenantId: string, scopes: string[] = ONBOARDING): Promise<void> {
  await owner.recordApproval({
    approvalId: randomUUID(),
    tenantId,
    approvedAt: new Date(),
    scopes,
  });
}

/** A sign-up the owner has approved and placed: the one the list is for. */
async function ready(name: string): Promise<Made> {
  const made = await signUp(name);
  await place(made.tenantId);
  await approve(made.tenantId);
  return made;
}

async function waiting(): Promise<string[]> {
  return (await attacher.awaiting()).map((w) => w.siteName);
}

interface Held {
  account: string;
  register: string[];
}

async function held(made: Made): Promise<Held> {
  const account = await fx.admin.query(
    'SELECT identity_org_id FROM portal.account WHERE account_id = $1',
    [made.accountId]
  );
  const register = await fx.admin.query(
    'SELECT zitadel_org_id FROM portal.tenant_register WHERE account_id = $1 ORDER BY created_at, tenant_id',
    [made.accountId]
  );
  return {
    account: (account.rows[0] as { identity_org_id: string }).identity_org_id,
    register: (register.rows as { zitadel_org_id: string }[]).map((r) => r.zitadel_org_id),
  };
}

const placeholderOf = (made: Made): string => `pending:${keyOf(made.subject)}`;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
  attacher = new IdentityAttacherDb(fx.identityAttacher);
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('the list holds the sign-ups waiting for an organisation, and nothing else of them', () => {
  it('lists an approved, placed sign-up with its site name, key and account alone', async () => {
    const made = await ready('list-ready-one');
    const found = (await attacher.awaiting()).filter((w) => w.siteName === 'list-ready-one');
    expect(found).toEqual([
      { accountId: made.accountId, siteName: 'list-ready-one', signupKey: keyOf(made.subject) },
    ]);
    const raw = await fx.identityAttacher.connect();
    try {
      await raw.query('BEGIN');
      await raw.query('SET LOCAL ROLE portal_identity_attacher');
      const result = await raw.query('SELECT * FROM portal.signups_awaiting_organisation()');
      expect(result.fields.map((f) => f.name)).toEqual(['account_id', 'site_name', 'signup_key']);
    } finally {
      await raw.query('ROLLBACK');
      raw.release();
    }
  });

  it('does not list a sign-up the owner has not approved', async () => {
    await signUp('list-unapproved');
    const placed = await signUp('list-unapproved-placed');
    await place(placed.tenantId);
    expect(await waiting()).not.toContain('list-unapproved');
    expect(await waiting()).not.toContain('list-unapproved-placed');
  });

  it('does not list an approved sign-up with no placement', async () => {
    const made = await signUp('list-unplaced');
    await approve(made.tenantId);
    expect(await waiting()).not.toContain('list-unplaced');
  });

  it('does not list a tenant whose only approval is a departure', async () => {
    const made = await signUp('list-only-departure');
    await place(made.tenantId);
    await approve(made.tenantId, ['departure']);
    expect(await waiting()).not.toContain('list-only-departure');
  });

  it('does not list a departed tenant, nor one under an erasure request', async () => {
    const departed = await ready('list-departed');
    await approve(departed.tenantId, ['departure']);
    const erased = await ready('list-erasing');
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      erased.tenantId,
    ]);
    const names = await waiting();
    expect(names).not.toContain('list-departed');
    expect(names).not.toContain('list-erasing');
  });

  it('does not list a demo, a tenant with no name, or one that already has its organisation', async () => {
    const demo = await ready('list-demo-kind');
    await fx.admin.query(
      "UPDATE portal.tenant_register SET kind = 'DEMO', tier = NULL WHERE tenant_id = $1",
      [demo.tenantId]
    );
    const unnamed = await ready('list-unnamed-one');
    await fx.admin.query(
      'UPDATE portal.tenant_register SET tenant_name = NULL WHERE tenant_id = $1',
      [unnamed.tenantId]
    );
    const attached = await ready('list-attached-one');
    expect(await attacher.attach(attached.accountId, 'org-list-attached-one')).toBe('recorded');
    const names = await waiting();
    expect(names).not.toContain('list-demo-kind');
    expect(names).not.toContain('list-unnamed-one');
    expect(names).not.toContain('list-attached-one');
  });

  it('does not list a sign-up whose account and register row do not both hold the placeholder with its key', async () => {
    const registerReal = await ready('list-register-real');
    await fx.admin.query(
      'UPDATE portal.tenant_register SET zitadel_org_id = $1 WHERE tenant_id = $2',
      ['org-list-register-real', registerReal.tenantId]
    );
    const accountReal = await ready('list-account-real');
    await fx.admin.query('UPDATE portal.account SET identity_org_id = $1 WHERE account_id = $2', [
      'org-list-account-real',
      accountReal.accountId,
    ]);
    const keyless = await ready('list-keyless-one');
    await fx.admin.query('UPDATE portal.account SET signup_key = NULL WHERE account_id = $1', [
      keyless.accountId,
    ]);
    const names = await waiting();
    expect(names).not.toContain('list-register-real');
    expect(names).not.toContain('list-account-real');
    expect(names).not.toContain('list-keyless-one');
  });

  it('lists them in the order the sign-ups were made', async () => {
    await ready('list-order-first');
    await ready('list-order-second');
    const names = await waiting();
    expect(names.indexOf('list-order-first')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('list-order-first')).toBeLessThan(names.indexOf('list-order-second'));
  });
});

describe('attaching records the organisation once, on the account and its register rows', () => {
  it('changes the placeholder on both, and then lists it no more', async () => {
    const made = await ready('attach-fresh-one');
    expect(await waiting()).toContain('attach-fresh-one');
    expect(await attacher.attach(made.accountId, 'org-attach-fresh-one')).toBe('recorded');
    expect(await held(made)).toEqual({
      account: 'org-attach-fresh-one',
      register: ['org-attach-fresh-one'],
    });
    expect(await waiting()).not.toContain('attach-fresh-one');
  });

  it('answers a repeat of the same organisation as recorded and changes nothing', async () => {
    const made = await ready('attach-repeat-one');
    await attacher.attach(made.accountId, 'org-attach-repeat-one');
    const before = await held(made);
    expect(await attacher.attach(made.accountId, 'org-attach-repeat-one')).toBe('recorded');
    expect(await held(made)).toEqual(before);
  });

  it('never replaces a real organisation: a different one is reported as drift', async () => {
    const made = await ready('attach-drift-one');
    await attacher.attach(made.accountId, 'org-attach-drift-one');
    expect(await attacher.attach(made.accountId, 'org-attach-drift-two')).toBe('drift');
    expect(await held(made)).toEqual({
      account: 'org-attach-drift-one',
      register: ['org-attach-drift-one'],
    });
  });

  it('two attaches racing with different organisations give one winner and one drift', async () => {
    const made = await ready('attach-race-one');
    const results = await Promise.all([
      attacher.attach(made.accountId, 'org-attach-race-a'),
      attacher.attach(made.accountId, 'org-attach-race-b'),
      attacher.attach(made.accountId, 'org-attach-race-a'),
      attacher.attach(made.accountId, 'org-attach-race-b'),
    ]);
    const winner = (await held(made)).account;
    expect(['org-attach-race-a', 'org-attach-race-b']).toContain(winner);
    expect(results.filter((r) => r === 'recorded')).toHaveLength(2);
    expect(results.filter((r) => r === 'drift')).toHaveLength(2);
    expect((await held(made)).register).toEqual([winner]);
  });

  it('refuses an organisation id that is a placeholder, or no plain id, and leaves the placeholder', async () => {
    const made = await ready('attach-shape-one');
    for (const bad of [
      `pending:${'a'.repeat(64)}`,
      'pending:',
      'none:',
      'none:anything',
      'erased:00000000-0000-4000-8000-000000000000',
      '',
      ' ',
      'org with space',
      'org\n',
      '-leading-dash',
      'x'.repeat(129),
      'org:colon',
    ]) {
      const refusal = await attacher.attach(made.accountId, bad).catch((e: unknown) => e);
      expect(refusal, JSON.stringify(bad)).toBeInstanceOf(OrganisationRefusedError);
      expect((refusal as OrganisationRefusedError).reason).toBe('shape');
    }
    expect(await held(made)).toEqual({
      account: placeholderOf(made),
      register: [placeholderOf(made)],
    });
    expect(await attacher.attach(made.accountId, 'x'.repeat(128))).toBe('recorded');
  });

  it('refuses an id another account holds, or another register row holds, and leaves the placeholder', async () => {
    const one = await ready('attach-taken-one');
    const two = await ready('attach-taken-two');
    await attacher.attach(one.accountId, 'org-attach-taken');
    const refusal = await attacher.attach(two.accountId, 'org-attach-taken').catch((e) => e);
    expect(refusal).toBeInstanceOf(OrganisationRefusedError);
    expect((refusal as OrganisationRefusedError).reason).toBe('taken');
    expect((await held(two)).account).toBe(placeholderOf(two));
    // The register's own: a tenant row another account holds under that id (here the fixture's demo).
    const other = await attacher.attach(two.accountId, 'org-b').catch((e) => e);
    expect(other).toBeInstanceOf(OrganisationRefusedError);
    expect((await held(two)).account).toBe(placeholderOf(two));
  });

  it('refuses an account that does not exist, and a value that is no account id', async () => {
    for (const account of ['86000000-0000-4000-8000-0000000000ff', 'not-a-uuid']) {
      const refusal = await attacher.attach(account, 'org-no-account').catch((e) => e);
      expect(refusal).toBeInstanceOf(OrganisationRefusedError);
      expect((refusal as OrganisationRefusedError).reason).toBe('account');
    }
  });

  it('records nothing for a sign-up never approved or never placed, and says so', async () => {
    const unapproved = await signUp('attach-unapproved');
    await place(unapproved.tenantId);
    const unplaced = await signUp('attach-unplaced');
    await approve(unplaced.tenantId);
    const departureOnly = await signUp('attach-only-departure');
    await place(departureOnly.tenantId);
    await approve(departureOnly.tenantId, ['departure']);
    for (const made of [unapproved, unplaced, departureOnly]) {
      expect(await attacher.attach(made.accountId, `org-${made.name}`), made.name).toBe(
        'not_attachable'
      );
      expect(await held(made), made.name).toEqual({
        account: placeholderOf(made),
        register: [placeholderOf(made)],
      });
    }
  });

  it('records nothing for a tenant that departed after the list was read', async () => {
    const made = await ready('attach-departs-after');
    expect(await waiting()).toContain('attach-departs-after');
    await approve(made.tenantId, ['departure']);
    expect(await attacher.attach(made.accountId, 'org-attach-departs-after')).toBe(
      'not_attachable'
    );
    expect(await held(made)).toEqual({
      account: placeholderOf(made),
      register: [placeholderOf(made)],
    });
  });

  it('records nothing for a tenant whose erasure was requested after the list was read', async () => {
    const made = await ready('attach-erasing-after');
    expect(await waiting()).toContain('attach-erasing-after');
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      made.tenantId,
    ]);
    expect(await attacher.attach(made.accountId, 'org-attach-erasing-after')).toBe(
      'not_attachable'
    );
    expect((await held(made)).account).toBe(placeholderOf(made));
  });
});

describe('the role holds no table privilege and executes only the two functions', () => {
  it('holds no privilege of any kind on any table, sequence or column in the portal schema', async () => {
    const tables = await fx.admin.query(
      `SELECT c.relname, p.priv
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname IN ('portal', 'public')
         CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(priv)
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND has_table_privilege('portal_identity_attacher', c.oid, p.priv)`
    );
    expect(tables.rows).toEqual([]);
    const columns = await fx.admin.query(
      `SELECT c.relname, a.attname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname IN ('portal', 'public')
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (has_column_privilege('portal_identity_attacher', c.oid, a.attnum, 'SELECT')
            OR has_column_privilege('portal_identity_attacher', c.oid, a.attnum, 'INSERT')
            OR has_column_privilege('portal_identity_attacher', c.oid, a.attnum, 'UPDATE'))`
    );
    expect(columns.rows).toEqual([]);
    const sequences = await fx.admin.query(
      `SELECT c.relname FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname IN ('portal', 'public')
        WHERE c.relkind = 'S'
          AND (has_sequence_privilege('portal_identity_attacher', c.oid, 'USAGE')
            OR has_sequence_privilege('portal_identity_attacher', c.oid, 'SELECT')
            OR has_sequence_privilege('portal_identity_attacher', c.oid, 'UPDATE'))`
    );
    expect(sequences.rows).toEqual([]);
  });

  it('may execute exactly two functions in the portal and public schemas', async () => {
    const result = await fx.admin.query(
      `SELECT n.nspname || '.' || p.proname AS name
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('portal', 'public')
          AND has_function_privilege('portal_identity_attacher', p.oid, 'EXECUTE')
        ORDER BY 1`
    );
    expect((result.rows as { name: string }[]).map((r) => r.name)).toEqual([
      'portal.attach_organisation',
      'portal.signups_awaiting_organisation',
    ]);
  });

  it('runs both functions with its owner rights, a fixed search path, and nobody else may call them', async () => {
    const result = await fx.admin.query(
      `SELECT p.proname, p.prosecdef, p.proconfig::text AS config,
              has_function_privilege('portal_prospect', p.oid, 'EXECUTE') AS prospect,
              has_function_privilege('portal_tenant', p.oid, 'EXECUTE') AS tenant,
              has_function_privilege('portal_owner', p.oid, 'EXECUTE') AS owner,
              has_function_privilege('portal_controller', p.oid, 'EXECUTE') AS controller
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'portal'
        WHERE p.proname IN ('attach_organisation', 'signups_awaiting_organisation')`
    );
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows as Record<string, unknown>[]) {
      expect(row['prosecdef']).toBe(true);
      expect(row['config']).toContain('search_path=pg_catalog, pg_temp');
      expect([row['prospect'], row['tenant'], row['owner'], row['controller']]).toEqual([
        false,
        false,
        false,
        false,
      ]);
    }
  });

  it('is refused every table read and write, and every other function, as the login', async () => {
    for (const statement of [
      'SELECT * FROM portal.tenant_register',
      'SELECT * FROM portal.account',
      'SELECT * FROM portal.approval',
      'UPDATE portal.account SET identity_org_id = identity_org_id',
      'UPDATE portal.tenant_register SET zitadel_org_id = zitadel_org_id',
      'DELETE FROM portal.tenant_register',
      "INSERT INTO portal.account (identity_org_id) VALUES ('org-attacher-insert')",
      "SELECT portal.accept_signup('probe', 'probe-name-x')",
      "SELECT portal.erase_tenant_history('86000000-0000-4000-8000-0000000000aa')",
    ]) {
      const client = await fx.identityAttacher.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE portal_identity_attacher');
        await expect(client.query(statement), statement).rejects.toThrow(/permission denied/);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
  });

  it('is the only role the attacher login may assume, and no other login may assume its role', async () => {
    const client = await fx.identityAttacher.connect();
    try {
      for (const role of [
        'portal_tenant',
        'portal_owner',
        'portal_provisioner',
        'portal_prospect',
        'portal_controller',
        'portal_documents_reader',
      ]) {
        await client.query('BEGIN');
        await expect(client.query(`SET LOCAL ROLE ${role}`), role).rejects.toThrow(
          /permission denied/
        );
        await client.query('ROLLBACK');
      }
    } finally {
      client.release();
    }
    for (const pool of [fx.tenant, fx.owner, fx.provisioner, fx.prospect, fx.controller]) {
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await expect(other.query('SET LOCAL ROLE portal_identity_attacher')).rejects.toThrow(
          /permission denied/
        );
      } finally {
        await other.query('ROLLBACK').catch(() => undefined);
        other.release();
      }
    }
  });
});
