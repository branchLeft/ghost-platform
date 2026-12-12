import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityAttacherDb, OrganisationRefusedError } from '../src/identityAttacher/index.js';
import { OwnerDb } from '../src/owner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';

// Each rule of the two functions is shown to matter: the function is changed once, in the
// database, so the rule is gone, and a scenario that depends on the rule shows the harm; then
// the committed function is put back and the same scenario shows none. The text of each
// function comes from the migration, so the test cannot drift from what ships.

const MIGRATION = readFileSync(
  new URL('../drizzle/0030_identity_attach.sql', import.meta.url),
  'utf8'
);
const LIST = /CREATE FUNCTION portal\.signups_awaiting_organisation[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];
const ATTACH = /CREATE FUNCTION portal\.attach_organisation[\s\S]*?\n\$\$;/.exec(MIGRATION)?.[0];

let fx: Fixture;
let prospect: ProspectDb;
let owner: OwnerDb;
let attacher: IdentityAttacherDb;
let counter = 0;
let slot = 0;

interface Made {
  name: string;
  tenantId: string;
  accountId: string;
}

async function signUp(base: string): Promise<Made> {
  // Each scenario runs twice, as committed and cut, so each run takes a name of its own.
  const name = `${base}-${(counter += 1)}`;
  await prospect.signUp(`sabotage-subject-${counter}-of-a-visitor`, name);
  const found = await fx.admin.query(
    'SELECT tenant_id, account_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  const row = found.rows[0] as { tenant_id: string; account_id: string };
  return { name, tenantId: row.tenant_id, accountId: row.account_id };
}

async function place(made: Made): Promise<void> {
  slot += 1;
  await owner.setPlacement(made.tenantId, { ring: 'entry', host: 'app-t1', slot }, 'sabotage-test');
}

async function approve(made: Made, scopes: string[] = ['setup', 'web-address', 'first-deploy']) {
  await owner.recordApproval({
    approvalId: randomUUID(),
    tenantId: made.tenantId,
    approvedAt: new Date(),
    scopes,
  });
}

async function ready(name: string): Promise<Made> {
  const made = await signUp(name);
  await place(made);
  await approve(made);
  return made;
}

/** True when the attach is refused cleanly as taken, not left to the table's own unique index. */
async function refusedAsTaken(accountId: string, organisation: string): Promise<boolean> {
  const error = await attacher.attach(accountId, organisation).then(
    () => undefined,
    (e: unknown) => e
  );
  return error instanceof OrganisationRefusedError && error.reason === 'taken';
}

const listed = async (made: Made): Promise<boolean> =>
  (await attacher.awaiting()).some((w) => w.accountId === made.accountId);

async function sql(statement: string, values: unknown[] = []): Promise<void> {
  await fx.admin.query(statement, values);
}

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
  attacher = new IdentityAttacherDb(fx.identityAttacher);
  await sql('GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect');
  // Some other tenant is approved, so a rule that asks "is there any approval" cannot pass for the
  // wrong reason.
  await ready('sabotage-anchor');
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** Runs `work` with the function changed once from `from` to `to`, then puts the committed one back. */
async function mutated<T>(
  text: string | undefined,
  from: string,
  to: string,
  work: () => Promise<T>
): Promise<T> {
  if (text === undefined) throw new Error('the migration lacks the function');
  if (text.split(from).length !== 2) {
    throw new Error(`the target must occur exactly once in the function: ${from}`);
  }
  const replace = (value: string): string =>
    value.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(text.replace(from, () => to)));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(text));
  }
}

/** A scenario answers whether the harm showed: true means the rule was missing. */
interface Rule {
  rule: string;
  text: () => string | undefined;
  from: string;
  to: string;
  harm: () => Promise<boolean>;
}

const RULES: Rule[] = [
  {
    rule: 'the list needs an onboarding approval',
    text: () => LIST,
    from: "p.tenant_id = r.tenant_id AND NOT (p.scopes @> ARRAY['departure']::text[])",
    to: 'true',
    harm: async () => {
      const made = await signUp('sab-list-unapproved');
      await place(made);
      return listed(made);
    },
  },
  {
    rule: 'the list leaves out a departed tenant',
    text: () => LIST,
    from: "p.tenant_id = r.tenant_id AND p.scopes @> ARRAY['departure']::text[]",
    to: 'false',
    harm: async () => {
      const made = await ready('sab-list-departed');
      await approve(made, ['departure']);
      return listed(made);
    },
  },
  {
    rule: 'the list leaves out a tenant under an erasure request',
    text: () => LIST,
    from: 'SELECT 1 FROM portal.tenant_erasure_request AS e WHERE e.tenant_id = r.tenant_id',
    to: 'SELECT 1 WHERE false',
    harm: async () => {
      const made = await ready('sab-list-erasing');
      await sql('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
        made.tenantId,
      ]);
      return listed(made);
    },
  },
  {
    rule: 'the list needs a placement',
    text: () => LIST,
    from: 'r.ring IS NOT NULL AND r.host IS NOT NULL AND r.slot IS NOT NULL',
    to: 'true',
    harm: async () => {
      const made = await signUp('sab-list-unplaced');
      await approve(made);
      return listed(made);
    },
  },
  {
    rule: 'the list is of real tenants',
    text: () => LIST,
    from: "r.kind = 'REAL'",
    to: 'true',
    harm: async () => {
      const made = await ready('sab-list-demo');
      await sql("UPDATE portal.tenant_register SET kind = 'DEMO' WHERE tenant_id = $1", [
        made.tenantId,
      ]);
      return listed(made);
    },
  },
  {
    rule: 'the list needs a site name',
    text: () => LIST,
    from: 'r.tenant_name IS NOT NULL',
    to: 'true',
    harm: async () => {
      const made = await ready('sab-list-unnamed');
      await sql('UPDATE portal.tenant_register SET tenant_name = NULL WHERE tenant_id = $1', [
        made.tenantId,
      ]);
      return (await attacher.awaiting()).some((w) => w.accountId === made.accountId);
    },
  },
  {
    rule: 'the list needs the register row to hold the placeholder',
    text: () => LIST,
    from: "AND r.zitadel_org_id = 'pending:' || a.signup_key",
    to: 'AND true',
    harm: async () => {
      const made = await ready('sab-list-register-real');
      await sql('UPDATE portal.tenant_register SET zitadel_org_id = $1 WHERE tenant_id = $2', [
        `org-${made.name}`,
        made.tenantId,
      ]);
      return listed(made);
    },
  },
  {
    rule: 'the list needs the account to hold the placeholder',
    text: () => LIST,
    from: "AND a.identity_org_id = 'pending:' || a.signup_key",
    to: 'AND true',
    harm: async () => {
      const made = await ready('sab-list-account-real');
      await sql('UPDATE portal.account SET identity_org_id = $1 WHERE account_id = $2', [
        `org-${made.name}`,
        made.accountId,
      ]);
      return listed(made);
    },
  },
  {
    rule: 'attach refuses an organisation id that is not a plain id',
    text: () => ATTACH,
    from: "p_organisation IS NULL OR p_organisation !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'",
    to: 'false',
    harm: async () => {
      const made = await ready('sab-attach-shape');
      const bad = `pending:${'c'.repeat(64)}`;
      const answer = await attacher.attach(made.accountId, bad).catch(() => 'refused');
      return answer !== 'refused';
    },
  },
  {
    rule: 'attach refuses an id another account holds',
    text: () => ATTACH,
    from: 'o.identity_org_id = p_organisation AND o.account_id <> p_account',
    to: 'false',
    harm: async () => {
      const one = await ready('sab-attach-taken-a');
      const two = await ready('sab-attach-taken-b');
      await sql('UPDATE portal.account SET identity_org_id = $1 WHERE account_id = $2', [
        `org-${one.name}`,
        one.accountId,
      ]);
      return !(await refusedAsTaken(two.accountId, `org-${one.name}`));
    },
  },
  {
    rule: 'attach refuses an id another register row holds',
    text: () => ATTACH,
    from: 'o.zitadel_org_id = p_organisation AND o.account_id IS DISTINCT FROM p_account',
    to: 'false',
    harm: async () => {
      const one = await ready('sab-attach-reg-a');
      const two = await ready('sab-attach-reg-b');
      await sql('UPDATE portal.tenant_register SET zitadel_org_id = $1 WHERE tenant_id = $2', [
        `org-${one.name}`,
        one.tenantId,
      ]);
      return !(await refusedAsTaken(two.accountId, `org-${one.name}`));
    },
  },
  {
    rule: 'attach never replaces a real organisation',
    text: () => ATTACH,
    from: "IF v_key IS NULL OR v_held <> 'pending:' || v_key THEN",
    to: 'IF false THEN',
    harm: async () => {
      const made = await ready('sab-attach-once');
      await attacher.attach(made.accountId, `org-${made.name}-1`);
      const answer = await attacher.attach(made.accountId, `org-${made.name}-2`);
      return answer === 'recorded';
    },
  },
  {
    rule: 'attach needs an onboarding approval',
    text: () => ATTACH,
    from: "p.tenant_id = r.tenant_id AND NOT (p.scopes @> ARRAY['departure']::text[])",
    to: 'true',
    harm: async () => {
      const made = await signUp('sab-attach-unapproved');
      await place(made);
      return (await attacher.attach(made.accountId, `org-${made.name}`)) === 'recorded';
    },
  },
  {
    rule: 'attach needs a placement',
    text: () => ATTACH,
    from: 'AND r.ring IS NOT NULL AND r.host IS NOT NULL AND r.slot IS NOT NULL',
    to: 'AND true',
    harm: async () => {
      const made = await signUp('sab-attach-unplaced');
      await approve(made);
      return (await attacher.attach(made.accountId, `org-${made.name}`)) === 'recorded';
    },
  },
  {
    rule: 'attach leaves a tenant that departed after the list was read',
    text: () => ATTACH,
    from: "\n             WHERE p.tenant_id = r.tenant_id AND p.scopes @> ARRAY['departure']::text[]",
    to: '\n             WHERE false',
    harm: async () => {
      const made = await ready('sab-attach-departed');
      await listed(made);
      await approve(made, ['departure']);
      return (await attacher.attach(made.accountId, `org-${made.name}`)) === 'recorded';
    },
  },
  {
    rule: 'attach leaves a tenant whose erasure was requested after the list was read',
    text: () => ATTACH,
    from: '\n            SELECT 1 FROM portal.tenant_erasure_request AS e WHERE e.tenant_id = r.tenant_id',
    to: '\n            SELECT 1 WHERE false',
    harm: async () => {
      const made = await ready('sab-attach-erasing');
      await sql('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
        made.tenantId,
      ]);
      return (await attacher.attach(made.accountId, `org-${made.name}`)) === 'recorded';
    },
  },
];

describe.each(RULES)('sabotage: $rule', (rule) => {
  it('holds as committed: the harm does not show', async () => {
    expect(await rule.harm()).toBe(false);
  });

  it('with the rule cut out, the harm shows: the test of the rule would be red', async () => {
    const shown = await mutated(rule.text(), rule.from, rule.to, rule.harm);
    expect(shown).toBe(true);
  });
});

describe('sabotage: attach writes the register row as well as the account', () => {
  it('with the register update cut out, the register row keeps the placeholder', async () => {
    const harm = async (base: string): Promise<boolean> => {
      const made = await ready(base);
      const name = made.name;
      await attacher.attach(made.accountId, `org-${name}`);
      const row = await fx.admin.query(
        'SELECT zitadel_org_id FROM portal.tenant_register WHERE tenant_id = $1',
        [made.tenantId]
      );
      return (row.rows[0] as { zitadel_org_id: string }).zitadel_org_id !== `org-${name}`;
    };
    expect(await harm('sab-register-held')).toBe(false);
    const shown = await mutated(
      ATTACH,
      'SET zitadel_org_id = p_organisation',
      'SET zitadel_org_id = r.zitadel_org_id',
      () => harm('sab-register-cut')
    );
    expect(shown).toBe(true);
  });
});
