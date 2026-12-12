import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import {
  ProspectDb,
  SignupAlreadyOpenError,
  TenantNameLookalikeError,
  TenantNameReservedError,
} from '../src/prospect/index.js';
import { createFixture, ORG_A, type Fixture } from './helpers.js';

// Each control of the sign-up function is proven by sabotage: the same scenario
// runs against the function as committed (the control holds) and against the same
// function with that one protection cut out (the harm happens). The mutated text
// is the committed migration's own, changed once, and a change that matches
// nothing throws, so a sabotage cannot turn into a no-op when the function moves.

const MIGRATION = readFileSync(
  new URL('../drizzle/0029_tenant_signup.sql', import.meta.url),
  'utf8'
);
const FUNCTION_TEXT = /CREATE FUNCTION portal\.accept_signup[\s\S]*?\n\$\$;/.exec(MIGRATION)?.[0];

const RESERVED_RAISE = `    RAISE EXCEPTION 'the sign-up name is reserved'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'signup_name_reserved';`;
const LOOKALIKE_RAISE = `    RAISE EXCEPTION 'the sign-up name is too like a name already held'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'signup_name_lookalike';`;
const LOCK = "PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));";
const REPEAT = "RETURN 'repeat';";
const LABEL = "PERFORM set_config('portal.changed_by', 'signup', true);";
const ORG = "v_org := 'pending:' || encode(sha256(convert_to(p_subject, 'UTF8')), 'hex');";

let fx: Fixture;
let prospect: ProspectDb;
let counter = 0;
const subjectOf = (): string => `sabotage-subject-${(counter += 1)}`;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
  await new OwnerDb(fx.owner).registerTenant({
    tenantId: '83000000-0000-4000-8000-000000000001',
    zitadelOrgId: 'org-sabotage-held',
    kind: 'REAL',
    tenantName: 'sabotage-held',
  });
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** Runs `work` with the function changed once from `from` to `to`, then puts the committed one back. */
async function mutated<T>(from: string, to: string, work: () => Promise<T>): Promise<T> {
  if (FUNCTION_TEXT === undefined) throw new Error('the migration holds no sign-up function');
  if (FUNCTION_TEXT.split(from).length !== 2) {
    throw new Error('the target must occur exactly once in the sign-up function');
  }
  const replace = (text: string): string =>
    text.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(FUNCTION_TEXT.replace(from, to)));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(FUNCTION_TEXT));
  }
}

async function refusal(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return undefined;
}

async function winners(spellings: string[]): Promise<number> {
  const results = await Promise.allSettled(spellings.map((s) => prospect.signUp(subjectOf(), s)));
  return results.filter((r) => r.status === 'fulfilled').length;
}

describe('sabotage: a reserved name is refused', () => {
  it('holds as committed', async () => {
    expect(await refusal(prospect.signUp(subjectOf(), 'monitoring'))).toBeInstanceOf(
      TenantNameReservedError
    );
  });

  it('with the refusal cut out, a platform name is taken: the reserved-name tests would be red', async () => {
    await mutated(RESERVED_RAISE, 'NULL;', async () => {
      expect(await prospect.signUp(subjectOf(), 'monitoring')).toBe('created');
    });
  });
});

describe('sabotage: a host of the estate is reserved', () => {
  it('holds as committed, with or without the hyphen', async () => {
    for (const name of ['edge-t', 'edget']) {
      expect(await refusal(prospect.signUp(subjectOf(), name))).toBeInstanceOf(
        TenantNameReservedError
      );
    }
  });

  it('with the host left off the list, it is taken in both spellings: the host test would be red', async () => {
    await mutated("'edge1', 'edge-t', ", "'edge1', ", async () => {
      expect(await prospect.signUp(subjectOf(), 'edget')).toBe('created');
    });
  });
});

describe('sabotage: a look-alike of a held name is refused', () => {
  it('holds as committed', async () => {
    expect(await refusal(prospect.signUp(subjectOf(), 'sab0tage-held'))).toBeInstanceOf(
      TenantNameLookalikeError
    );
  });

  it('with the refusal cut out, the look-alike is accepted: the look-alike tests would be red', async () => {
    await mutated(LOOKALIKE_RAISE, 'NULL;', async () => {
      expect(await prospect.signUp(subjectOf(), 'sab0tage-held')).toBe('created');
    });
  });
});

describe('sabotage: one sign-up at a time', () => {
  const round = (n: number): string[] =>
    ['twin', 'tw1n', 't-win', 'twln', 'twi-n'].map((s) => `race${n}-${s}`);

  it('holds as committed: look-alike spellings sent together give one winner, every round', async () => {
    for (let n = 0; n < 6; n += 1) expect(await winners(round(100 + n))).toBe(1);
  });

  it('with the lock cut out, look-alikes sent together can both win: the race test would be red', async () => {
    const counts: number[] = [];
    await mutated(LOCK, 'NULL;', async () => {
      for (let n = 0; n < 40 && counts.every((c) => c <= 1); n += 1) {
        counts.push(await winners(round(200 + n)));
      }
    });
    expect(Math.max(...counts)).toBeGreaterThan(1);
  });
});

describe('sabotage: the same sign-up again is one row', () => {
  it('holds as committed', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'repeat-control');
    expect(await prospect.signUp(subject, 'repeat-control')).toBe('repeat');
  });

  it('with the repeat answer cut out, the second try is refused as a second sign-up: the repeat test would be red', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'repeat-cut');
    await mutated(REPEAT, 'NULL;', async () => {
      expect(await refusal(prospect.signUp(subject, 'repeat-cut'))).toBeInstanceOf(
        SignupAlreadyOpenError
      );
    });
  });
});

describe('sabotage: the history label is the function own', () => {
  async function labelAfterForging(): Promise<string> {
    const name = `label-${(counter += 1)}-x`;
    const client = await fx.prospect.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_prospect');
      await client.query("SELECT set_config('portal.changed_by', 'forged-label', true)");
      await client.query('SELECT portal.accept_signup($1, $2)', [subjectOf(), name]);
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    const found = await fx.admin.query(
      `SELECT DISTINCT h.changed_by FROM portal.tenant_history h
         JOIN portal.tenant_register r ON r.tenant_id = h.tenant_id WHERE r.tenant_name = $1`,
      [name]
    );
    return String((found.rows[0] as { changed_by: string }).changed_by);
  }

  it('holds as committed', async () => {
    expect(await labelAfterForging()).toBe('signup');
  });

  it('with the label cut out, a forged label stands in the history: the label test would be red', async () => {
    await mutated(LABEL, 'NULL;', async () => {
      expect(await labelAfterForging()).toBe('forged-label');
    });
  });
});

describe('sabotage: the identity organisation is never the visitor own', () => {
  it('holds as committed: a subject equal to a real organisation makes a placeholder', async () => {
    await prospect.signUp(ORG_A, 'org-control');
    const found = await fx.admin.query(
      "SELECT zitadel_org_id FROM portal.tenant_register WHERE tenant_name = 'org-control'"
    );
    expect((found.rows[0] as { zitadel_org_id: string }).zitadel_org_id).toMatch(/^pending:/);
  });

  it('with the placeholder cut out, a fresh subject becomes the tenant organisation itself: the placeholder test would be red', async () => {
    const subject = subjectOf();
    await mutated(ORG, 'v_org := p_subject;', async () => {
      await prospect.signUp(subject, 'org-cut');
    });
    const found = await fx.admin.query(
      "SELECT zitadel_org_id FROM portal.tenant_register WHERE tenant_name = 'org-cut'"
    );
    expect((found.rows[0] as { zitadel_org_id: string }).zitadel_org_id).toBe(subject);
  });
});
