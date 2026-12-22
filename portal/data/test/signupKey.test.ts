import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OwnerDb,
  isPendingOrganisation,
  pendingOrganisationFor,
  signupKeyFor,
} from '../src/owner/index.js';
import * as prospectEntry from '../src/prospect/index.js';
import {
  InvalidSignupError,
  ProspectDb,
  SignupAlreadyOpenError,
  isPendingOrganisation as isPendingFromProspect,
  pendingOrganisationFor as pendingFromProspect,
} from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';

// The known answers the identity command is held to too: one JSON file, read
// here as JSON so this package's CI needs no tsconfig from the identity service.
interface SignupKeyVector {
  readonly name: string;
  readonly subject: string;
  readonly key: string;
}
const SIGNUP_KEY_VECTORS: readonly SignupKeyVector[] = JSON.parse(
  readFileSync(
    new URL('../../../services/identity/test/signupKeyVectors.json', import.meta.url),
    'utf8'
  )
);

// `account.signup_key` is what holds an identity to one open sign-up after a later job
// replaces the `pending:` placeholder with the real organisation id. It holds the SHA-256
// of the subject and nothing else of the visitor, and tenant erasure nulls it. Another
// program recomputes the placeholder, so its exact format is pinned here.

let fx: Fixture;
let prospect: ProspectDb;
let owner: OwnerDb;
let counter = 0;
const subjectOf = (): string => `key-subject-${(counter += 1)}-of-a-visitor`;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
}, 60000);

afterAll(async () => {
  await fx.close();
});

async function count(table: 'tenant_register' | 'account'): Promise<number> {
  const result = await fx.admin.query(`SELECT count(*)::int AS n FROM portal.${table}`);
  return Number((result.rows[0] as { n: number }).n);
}

interface Stored {
  tenant_id: string;
  account_id: string;
  zitadel_org_id: string;
  identity_org_id: string;
  signup_key: string | null;
}

async function storedFor(name: string): Promise<Stored> {
  const result = await fx.admin.query(
    `SELECT r.tenant_id, r.account_id, r.zitadel_org_id, a.identity_org_id, a.signup_key
       FROM portal.tenant_register r JOIN portal.account a ON a.account_id = r.account_id
      WHERE r.tenant_name = $1`,
    [name]
  );
  return result.rows[0] as Stored;
}

/** What the later job does: replace the placeholder by a real organisation id on both rows. */
async function attach(stored: Stored, organisation: string): Promise<void> {
  await fx.admin.query(
    'UPDATE portal.tenant_register SET zitadel_org_id = $1 WHERE tenant_id = $2',
    [organisation, stored.tenant_id]
  );
  await fx.admin.query('UPDATE portal.account SET identity_org_id = $1 WHERE account_id = $2', [
    organisation,
    stored.account_id,
  ]);
}

describe('the placeholder format is pinned', () => {
  it('is pending: and the SHA-256 of the UTF-8 subject, in lower-case hex', () => {
    // A known SHA-256 vector, so the pin does not depend on the code that builds it.
    expect(pendingOrganisationFor('abc')).toBe(
      'pending:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    const subject = 'sub-ünï-ca-d€';
    expect(pendingOrganisationFor(subject)).toBe(
      `pending:${createHash('sha256').update(Buffer.from(subject, 'utf8')).digest('hex')}`
    );
  });

  it('is held to the known answers the identity command is held to', () => {
    // One list of subjects with their SHA-256, made with `shasum -a 256` and not by this code,
    // read by both sides that must agree: this one and the identity command's.
    for (const vector of SIGNUP_KEY_VECTORS) {
      expect(signupKeyFor(vector.subject), vector.name).toBe(vector.key);
      expect(pendingOrganisationFor(vector.subject), vector.name).toBe(`pending:${vector.key}`);
    }
  });

  it('is what the database stores for each known answer the sign-up accepts, and it refuses the rest', async () => {
    let index = 0;
    for (const vector of SIGNUP_KEY_VECTORS) {
      index += 1;
      const name = `vector-${index}`;
      if (vector.subject.trim() === '' || vector.subject.length > 255) {
        await expect(prospect.signUp(vector.subject, name), vector.name).rejects.toThrow(
          InvalidSignupError
        );
        continue;
      }
      expect(await prospect.signUp(vector.subject, name), vector.name).toBe('created');
      const stored = await storedFor(name);
      expect(stored.signup_key, vector.name).toBe(vector.key);
      expect(stored.zitadel_org_id, vector.name).toBe(`pending:${vector.key}`);
      expect(stored.identity_org_id, vector.name).toBe(`pending:${vector.key}`);
    }
  });

  it('is the same function from the front door entry point and the owner entry point', () => {
    expect(pendingFromProspect).toBe(pendingOrganisationFor);
    expect(isPendingFromProspect).toBe(isPendingOrganisation);
    expect(prospectEntry.PENDING_ORGANISATION_PREFIX).toBe('pending:');
  });

  it('is recognised by isPendingOrganisation and nothing looser is', () => {
    const good = pendingOrganisationFor('anyone');
    expect(isPendingOrganisation(good)).toBe(true);
    for (const bad of [
      good.toUpperCase(),
      `pending:${'A'.repeat(64)}`,
      good.slice(0, -1),
      `${good}0`,
      `${good}\n`,
      ` ${good}`,
      good.slice('pending:'.length),
      `Pending:${'a'.repeat(64)}`,
      `pending: ${'a'.repeat(63)}`,
      `none:${'a'.repeat(64)}`,
      `erased:${'a'.repeat(64)}`,
      'pending:',
      '',
      'org-123456789',
      '123456789012345678',
      undefined,
      null,
      42,
      {},
    ]) {
      expect(isPendingOrganisation(bad), String(bad)).toBe(false);
    }
  });

  it('is what the database function stores, on the register row and the account', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'key-format');
    const stored = await storedFor('key-format');
    expect(stored.zitadel_org_id).toBe(pendingOrganisationFor(subject));
    expect(stored.identity_org_id).toBe(pendingOrganisationFor(subject));
    expect(isPendingOrganisation(stored.zitadel_org_id)).toBe(true);
  });
});

describe('the key holds the same digest as the placeholder and nothing else', () => {
  it('stores the lower-case SHA-256 of the subject on the account', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'key-stored');
    const stored = await storedFor('key-stored');
    expect(stored.signup_key).toBe(createHash('sha256').update(subject, 'utf8').digest('hex'));
    expect(`pending:${stored.signup_key}`).toBe(stored.zitadel_org_id);
  });

  it('keeps no plain subject and no address in any column of either row', async () => {
    const subject = 'ana-the-visitor@example.test';
    await prospect.signUp(subject, 'key-nodata');
    const stored = await storedFor('key-nodata');
    const rows = await fx.admin.query(
      `SELECT to_jsonb(r) AS r, to_jsonb(a) AS a
         FROM portal.tenant_register r JOIN portal.account a ON a.account_id = r.account_id
        WHERE r.tenant_id = $1`,
      [stored.tenant_id]
    );
    const text = JSON.stringify(rows.rows);
    expect(text).not.toContain('ana-the-visitor');
    expect(text).not.toContain('example.test');
  });

  it('refuses a key that is not 64 lower-case hex characters, and a second account with the same key', async () => {
    const key = 'a'.repeat(64);
    await fx.admin.query(
      'INSERT INTO portal.account (identity_org_id, signup_key) VALUES ($1, $2)',
      ['org-key-direct-1', key]
    );
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'subject-in-plain-text', '']) {
      await expect(
        fx.admin.query('INSERT INTO portal.account (identity_org_id, signup_key) VALUES ($1, $2)', [
          `org-key-bad-${bad.length}`,
          bad,
        ])
      ).rejects.toThrow(/account_signup_key_shape/);
    }
    await expect(
      fx.admin.query('INSERT INTO portal.account (identity_org_id, signup_key) VALUES ($1, $2)', [
        'org-key-direct-2',
        key,
      ])
    ).rejects.toThrow(/account_signup_key_unique/);
    // Accounts no sign-up made hold no key, and any number may.
    await fx.admin.query('INSERT INTO portal.account (identity_org_id) VALUES ($1), ($2)', [
      'org-key-none-1',
      'org-key-none-2',
    ]);
  });
});

describe('one open sign-up per identity survives the placeholder being replaced', () => {
  it('a sign-up again after the placeholder is replaced by hand makes no second row', async () => {
    const subject = subjectOf();
    expect(await prospect.signUp(subject, 'held-after')).toBe('created');
    const stored = await storedFor('held-after');
    await attach(stored, 'org-real-after-attach-1');
    const registers = await count('tenant_register');
    const accounts = await count('account');

    // The same sign-up arriving again is a repeat: no new row and no change to the real organisation.
    expect(await prospect.signUp(subject, 'held-after')).toBe('repeat');
    // The same identity under another name is refused, and holds no second name.
    const refusal = await prospect.signUp(subject, 'held-another').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SignupAlreadyOpenError);

    expect(await count('tenant_register')).toBe(registers);
    expect(await count('account')).toBe(accounts);
    const after = await storedFor('held-after');
    expect(after.zitadel_org_id).toBe('org-real-after-attach-1');
    expect(after.identity_org_id).toBe('org-real-after-attach-1');
    expect(after.signup_key).toBe(stored.signup_key);
    const other = await fx.admin.query(
      "SELECT count(*)::int AS n FROM portal.tenant_register WHERE tenant_name = 'held-another'"
    );
    expect(Number((other.rows[0] as { n: number }).n)).toBe(0);
  });

  it('five at once after the replacement still make no second row', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'held-race');
    await attach(await storedFor('held-race'), 'org-real-after-attach-2');
    const before = await count('tenant_register');
    const results = await Promise.allSettled(
      ['held-race', 'held-race', 'held-race-b', 'held-race-c', 'held-race'].map((name) =>
        prospect.signUp(subject, name)
      )
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(
      results.filter((r) => r.status === 'rejected' && r.reason instanceof SignupAlreadyOpenError)
    ).toHaveLength(2);
    expect(await count('tenant_register')).toBe(before);
  });

  it('another identity is not held by it', async () => {
    await prospect.signUp(subjectOf(), 'held-first-one');
    expect(await prospect.signUp(subjectOf(), 'held-second-one')).toBe('created');
  });
});

describe('tenant erasure nulls the key', () => {
  async function erase(tenantId: string): Promise<void> {
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      tenantId,
    ]);
    expect(await owner.recordKeyDestroyed(tenantId)).toBe(true);
  }

  it('nulls the key and overwrites a pending placeholder, so no digest is left in a row', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'erase-pending');
    const stored = await storedFor('erase-pending');
    expect(stored.signup_key).not.toBeNull();
    await erase(stored.tenant_id);
    const after = await storedFor('erase-pending');
    expect(after.signup_key).toBeNull();
    expect(isPendingOrganisation(after.zitadel_org_id)).toBe(false);
    expect(isPendingOrganisation(after.identity_org_id)).toBe(false);
    const everything = JSON.stringify(
      (
        await fx.admin.query(
          `SELECT to_jsonb(r) AS r, to_jsonb(a) AS a
             FROM portal.tenant_register r JOIN portal.account a ON a.account_id = r.account_id
            WHERE r.tenant_id = $1`,
          [stored.tenant_id]
        )
      ).rows
    );
    expect(everything).not.toContain(createHash('sha256').update(subject, 'utf8').digest('hex'));
    // The name stays held: nothing frees it.
    expect(after.tenant_id).toBe(stored.tenant_id);
  });

  it('keeps a real organisation id and nulls the key', async () => {
    await prospect.signUp(subjectOf(), 'erase-attached');
    const stored = await storedFor('erase-attached');
    await attach(stored, 'org-real-erase-attached');
    await erase(stored.tenant_id);
    const after = await storedFor('erase-attached');
    expect(after.signup_key).toBeNull();
    expect(after.zitadel_org_id).toBe('org-real-erase-attached');
    expect(after.identity_org_id).toBe('org-real-erase-attached');
  });

  it('lets the same identity sign up again once erased, under a new account', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'erase-again-a');
    const first = await storedFor('erase-again-a');
    await erase(first.tenant_id);
    expect(await prospect.signUp(subject, 'erase-again-b')).toBe('created');
    const second = await storedFor('erase-again-b');
    expect(second.account_id).not.toBe(first.account_id);
    expect(second.signup_key).toBe(createHash('sha256').update(subject, 'utf8').digest('hex'));
  });

  it('keeps the key while another tenant of the same account is not yet erased', async () => {
    await prospect.signUp(subjectOf(), 'erase-shared-a');
    const first = await storedFor('erase-shared-a');
    const second = '84000000-0000-4000-8000-000000000002';
    await fx.admin.query(
      `INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, tenant_name, account_id)
       VALUES ($1, $2, 'REAL', 'erase-shared-b', $3)`,
      [second, 'org-erase-shared-second', first.account_id]
    );
    await erase(first.tenant_id);
    expect((await storedFor('erase-shared-a')).signup_key).toBe(first.signup_key);
    await erase(second);
    expect((await storedFor('erase-shared-a')).signup_key).toBeNull();
  });

  it('does not touch another account', async () => {
    await prospect.signUp(subjectOf(), 'erase-other-a');
    await prospect.signUp(subjectOf(), 'erase-other-b');
    const a = await storedFor('erase-other-a');
    const b = await storedFor('erase-other-b');
    await erase(a.tenant_id);
    const bAfter = await storedFor('erase-other-b');
    expect(bAfter).toEqual(b);
  });

  it('is refused before the erasure reaches key_destroyed, and then changes nothing', async () => {
    await prospect.signUp(subjectOf(), 'erase-early');
    const stored = await storedFor('erase-early');
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      stored.tenant_id,
    ]);
    await expect(
      fx.admin.query('SELECT portal.erase_tenant_history($1::uuid)', [stored.tenant_id])
    ).rejects.toThrow(/key_destroyed/);
    expect(await storedFor('erase-early')).toEqual(stored);
  });
});

// Sabotage: each function is changed once, in the database, and the test that guards it must go
// red; then the committed text is put back and it is green. The text comes from the migration.

const MIGRATION = readFileSync(
  new URL('../drizzle/0029_tenant_signup.sql', import.meta.url),
  'utf8'
);
// The sign-up function is read from the migration that last replaced it (0033).
const SIGNUP_MIGRATION = readFileSync(
  new URL('../drizzle/0033_signup_reserved_name.sql', import.meta.url),
  'utf8'
);
const SIGNUP_FUNCTION =
  /CREATE (?:OR REPLACE )?FUNCTION portal\.accept_signup[\s\S]*?\n\$\$;/.exec(
    SIGNUP_MIGRATION
  )?.[0];
const ERASE_FUNCTION =
  /CREATE OR REPLACE FUNCTION portal\.erase_tenant_history[\s\S]*?\n\$\$;/.exec(MIGRATION)?.[0];
const KEY_LOOKUP = 'WHERE a.signup_key = v_key;';
const KEY_NULL = 'SET signup_key = NULL,';

async function mutated<T>(
  text: string | undefined,
  from: string,
  to: string,
  work: () => Promise<T>
): Promise<T> {
  if (text === undefined) throw new Error('the migration lacks the function');
  if (text.split(from).length !== 2) throw new Error('the target must occur exactly once');
  const replace = (value: string): string =>
    value.replace(/^CREATE FUNCTION/, 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(text.replace(from, () => to)));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(text));
  }
}

describe('sabotage: the key, not the placeholder, holds the identity', () => {
  async function secondSignupAfterAttach(name: string): Promise<unknown> {
    const subject = subjectOf();
    await prospect.signUp(subject, name);
    await attach(await storedFor(name), `org-real-${name}`);
    return prospect.signUp(subject, name).catch((error: unknown) => error);
  }

  it('holds as committed', async () => {
    expect(await secondSignupAfterAttach('sab-key-control')).toBe('repeat');
  });

  it('with the lookup back on the placeholder, the second sign-up is not a repeat: the test above would be red', async () => {
    const answer = await mutated(
      SIGNUP_FUNCTION,
      KEY_LOOKUP,
      'WHERE a.signup_key = v_key AND a.identity_org_id = v_org;',
      () => secondSignupAfterAttach('sab-key-cut')
    );
    expect(answer).not.toBe('repeat');
  });
});

describe('sabotage: erasure nulls the key', () => {
  async function keyAfterErasure(name: string): Promise<string | null> {
    await prospect.signUp(subjectOf(), name);
    const stored = await storedFor(name);
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      stored.tenant_id,
    ]);
    await owner.recordKeyDestroyed(stored.tenant_id);
    return (await storedFor(name)).signup_key;
  }

  it('holds as committed', async () => {
    expect(await keyAfterErasure('sab-erase-control')).toBeNull();
  });

  it('with the null cut out, the key stays after erasure: the erasure test would be red', async () => {
    const key = await mutated(ERASE_FUNCTION, KEY_NULL, 'SET signup_key = signup_key,', () =>
      keyAfterErasure('sab-erase-cut')
    );
    expect(key).not.toBeNull();
  });
});
