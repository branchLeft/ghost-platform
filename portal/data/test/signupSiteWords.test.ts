import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import {
  BYLINE_MAX,
  InvalidSiteWordsError,
  PUBLICATION_NAME_MAX,
  ProspectDb,
  TAGLINE_MAX,
} from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';
import { withFunctionChanged } from './sqlSabotage.js';

// The words a customer gives for their site at sign-up are kept on their register row as
// typed, are readable by the controller's roles and by no visitor, and go with an erasure.
// Every value here is a made-up placeholder.

let fx: Fixture;
let prospect: ProspectDb;
let owner: OwnerDb;
let counter = 0;
const subjectOf = (): string => `words-subject-${(counter += 1)}`;

interface Stored {
  tenant_id: string;
  publication_name: string | null;
  tagline: string | null;
  byline: string | null;
}

async function storedFor(name: string): Promise<Stored | undefined> {
  const result = await fx.admin.query(
    'SELECT tenant_id, publication_name, tagline, byline FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  return result.rows[0] as Stored | undefined;
}

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('the words are kept as typed', () => {
  it('keeps both, in any script, and removes only the outer space', async () => {
    const publicationName = 'The Café’s “Ōkina” & Sons <Placeholder> — 地方新聞';
    const tagline = "It's a placeholder: 100% näïve \\ $HOME 📰";
    const outcome = await prospect.signUp(subjectOf(), 'words-both', {
      publicationName: `  ${publicationName} `,
      tagline: `${tagline}  `,
    });
    expect(outcome).toBe('created');
    expect(await storedFor('words-both')).toMatchObject({
      publication_name: publicationName,
      tagline,
    });
  });

  it('keeps no tagline when none, or a blank one, was given', async () => {
    const given = [undefined, '', '   '];
    for (const [index, tagline] of given.entries()) {
      const name = `words-blank-${String(index)}`;
      await prospect.signUp(subjectOf(), name, { publicationName: 'PLACEHOLDER_NAME', tagline });
      expect(await storedFor(name)).toMatchObject({
        publication_name: 'PLACEHOLDER_NAME',
        tagline: null,
      });
    }
  });

  it('writes nothing on a repeat: the first words stay', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'words-repeat', { publicationName: 'FIRST', tagline: 'ONE' });
    expect(
      await prospect.signUp(subject, 'words-repeat', { publicationName: 'SECOND', tagline: 'TWO' })
    ).toBe('repeat');
    expect(await storedFor('words-repeat')).toMatchObject({
      publication_name: 'FIRST',
      tagline: 'ONE',
    });
  });

  it('keeps a byline in any script, trimmed, and none when blank or not given', async () => {
    const byline = 'Renée Ångström 李明 Ἀθηνᾶ';
    await prospect.signUp(subjectOf(), 'words-byline', {
      publicationName: 'PLACEHOLDER_NAME',
      byline: `  ${byline} `,
    });
    expect(await storedFor('words-byline')).toMatchObject({ byline });
    await prospect.signUp(subjectOf(), 'words-byline-blank', {
      publicationName: 'PLACEHOLDER_NAME',
      byline: '  ',
    });
    await prospect.signUp(subjectOf(), 'words-byline-none', {
      publicationName: 'PLACEHOLDER_NAME',
    });
    expect(await storedFor('words-byline-blank')).toMatchObject({ byline: null });
    expect(await storedFor('words-byline-none')).toMatchObject({ byline: null });
  });

  it('changes no other row', async () => {
    const before = await storedFor('words-both');
    await prospect.signUp(subjectOf(), 'words-neighbour', { publicationName: 'NEIGHBOUR' });
    expect(await storedFor('words-both')).toEqual(before);
  });
});

/** What is refused, whether the code or the table is asked. */
const REFUSED: Record<string, string> = {
  empty: '',
  'a line break': 'A\nB',
  'a tab': 'A\tB',
  'a C1 control': 'A\u0085B',
  'a line separator': 'A\u2028B',
  'a direction override': 'A\u202eB',
  'a direction isolate': 'A\u2066B',
  'a first hyphen': '--container=x',
};

describe('a word the site could not carry is refused, and leaves no sign-up', () => {
  const name = { ...REFUSED, 'too long': 'n'.repeat(PUBLICATION_NAME_MAX + 1) };
  it.each(Object.entries(name))('a publication name that is %s', async (_what, publicationName) => {
    const refused = await prospect
      .signUp(subjectOf(), 'words-refused', { publicationName })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(InvalidSiteWordsError);
    expect((refused as InvalidSiteWordsError).field).toBe('publicationName');
    if (publicationName !== '') expect(String(refused)).not.toContain(publicationName);
    expect(await storedFor('words-refused')).toBeUndefined();
  });

  it('a tagline that is malformed or too long', async () => {
    const { empty: _blankIsNone, ...malformed } = REFUSED;
    for (const tagline of [...Object.values(malformed), 't'.repeat(TAGLINE_MAX + 1)]) {
      const refused = await prospect
        .signUp(subjectOf(), 'words-refused', { publicationName: 'PLACEHOLDER_NAME', tagline })
        .catch((error: unknown) => error);
      expect((refused as InvalidSiteWordsError).field).toBe('tagline');
    }
    expect(await storedFor('words-refused')).toBeUndefined();
  });

  it('half of a surrogate pair, or a zero character, which the database cannot store', async () => {
    for (const publicationName of ['A\ud800B', 'A\0B']) {
      await expect(
        prospect.signUp(subjectOf(), 'words-refused', { publicationName })
      ).rejects.toThrow(InvalidSiteWordsError);
    }
  });

  it('a byline that is malformed or too long, and leaves no sign-up', async () => {
    const { empty: _blankIsNone, ...malformed } = REFUSED;
    for (const byline of [...Object.values(malformed), 'b'.repeat(BYLINE_MAX + 1)]) {
      const refused = await prospect
        .signUp(subjectOf(), 'words-byline-refused', {
          publicationName: 'PLACEHOLDER_NAME',
          byline,
        })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(InvalidSiteWordsError);
      expect((refused as InvalidSiteWordsError).field).toBe('byline');
    }
    expect(await storedFor('words-byline-refused')).toBeUndefined();
  });

  it('keeps the byline and the verified address of one sign-up together', async () => {
    const site = { publicationName: 'PLACEHOLDER_NAME', byline: 'PLACEHOLDER_BYLINE' };
    await prospect.signUp(subjectOf(), 'words-and-address', site, 'Person@Example.test');
    const stored = await storedFor('words-and-address');
    expect(stored).toMatchObject({
      publication_name: 'PLACEHOLDER_NAME',
      byline: 'PLACEHOLDER_BYLINE',
    });
    expect(await owner.signupAddressOf(stored?.tenant_id ?? '')).toBe('person@example.test');
  });

  it('leaves no sign-up and no address when the database refuses the byline', async () => {
    const before = await fx.admin.query('SELECT count(*) AS n FROM portal.signup_address');
    await expect(
      fx.admin.query('SELECT portal.accept_signup($1, $2, $3, $4, $5, $6)', [
        subjectOf(),
        'words-byline-undone',
        'PLACEHOLDER_NAME',
        null,
        'person@example.test',
        'b'.repeat(BYLINE_MAX + 1),
      ])
    ).rejects.toMatchObject({ constraint: 'tenant_register_byline_shape' });
    expect(await storedFor('words-byline-undone')).toBeUndefined();
    const after = await fx.admin.query('SELECT count(*) AS n FROM portal.signup_address');
    expect(after.rows).toEqual(before.rows);
  });

  it('takes a byline at the limit, counted in characters', async () => {
    await prospect.signUp(subjectOf(), 'words-byline-limit', {
      publicationName: 'PLACEHOLDER_NAME',
      byline: '📰'.repeat(BYLINE_MAX),
    });
    expect((await storedFor('words-byline-limit'))?.byline).toBe('📰'.repeat(BYLINE_MAX));
  });

  it('takes a name and a tagline at the limit, counted in characters', async () => {
    await prospect.signUp(subjectOf(), 'words-limit', {
      publicationName: '📰'.repeat(PUBLICATION_NAME_MAX),
      tagline: '📰'.repeat(TAGLINE_MAX),
    });
    expect((await storedFor('words-limit'))?.tagline).toBe('📰'.repeat(TAGLINE_MAX));
  });

  it('is refused by the database itself when the code is skipped, and the sign-up is undone', async () => {
    const call = (publicationName: string | null, tagline: string | null) =>
      fx.admin.query('SELECT portal.accept_signup($1, $2, $3, $4)', [
        subjectOf(),
        'words-skipped',
        publicationName,
        tagline,
      ]);
    for (const value of [...Object.values(REFUSED), 'x'.repeat(TAGLINE_MAX + 1)]) {
      await expect(call(value, null), JSON.stringify(value)).rejects.toMatchObject({
        constraint: 'tenant_register_publication_name_shape',
      });
      await expect(call('PLACEHOLDER_NAME', value), JSON.stringify(value)).rejects.toMatchObject({
        constraint: 'tenant_register_tagline_shape',
      });
    }
    expect(await storedFor('words-skipped')).toBeUndefined();
  });
});

describe('who can reach the words', () => {
  it('the front door may call the byline form and read no column of it', async () => {
    const result = await fx.admin.query(
      `SELECT has_function_privilege('portal_prospect', p.oid, 'EXECUTE') AS front_door,
              has_function_privilege('portal_tenant', p.oid, 'EXECUTE') AS tenant,
              has_any_column_privilege('portal_prospect', 'portal.tenant_register', 'SELECT, UPDATE') AS reads,
              p.prosecdef AS definer
         FROM pg_proc p WHERE p.oid = 'portal.accept_signup(text, text, text, text, text, text)'::regprocedure`
    );
    expect(result.rows).toEqual([{ front_door: true, tenant: false, reads: false, definer: true }]);
  });

  it('the front door may call the function and read neither column', async () => {
    const result = await fx.admin.query(
      `SELECT has_function_privilege('portal_prospect', p.oid, 'EXECUTE') AS front_door,
              has_function_privilege('portal_tenant', p.oid, 'EXECUTE') AS tenant,
              has_any_column_privilege('portal_prospect', 'portal.tenant_register', 'SELECT, UPDATE') AS reads,
              p.prosecdef AS definer
         FROM pg_proc p WHERE p.oid = 'portal.accept_signup(text, text, text, text)'::regprocedure`
    );
    expect(result.rows).toEqual([{ front_door: true, tenant: false, reads: false, definer: true }]);
  });

  it('the controller and the provisioning API read both and write neither', async () => {
    const result = await fx.admin.query(
      `SELECT r.role, c.col,
              has_column_privilege(r.role, 'portal.tenant_register', c.col, 'SELECT') AS reads,
              has_column_privilege(r.role, 'portal.tenant_register', c.col, 'UPDATE') AS writes
         FROM unnest(ARRAY['portal_controller', 'portal_provisioning_api']) AS r(role),
              unnest(ARRAY['publication_name', 'tagline']) AS c(col)`
    );
    expect(result.rows).toHaveLength(4);
    for (const row of result.rows) expect(row).toMatchObject({ reads: true, writes: false });
  });

  it('the release in service can still sign a visitor up with a name alone', async () => {
    const client = await fx.prospect.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_prospect');
      const old = await client.query('SELECT portal.accept_signup($1, $2) AS outcome', [
        subjectOf(),
        'words-old-release',
      ]);
      expect(old.rows).toEqual([{ outcome: 'created' }]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await storedFor('words-old-release')).toMatchObject({
      publication_name: null,
      tagline: null,
    });
  });
});

describe('erasure empties the words', () => {
  async function wordsAfterErasure(name: string): Promise<Stored | undefined> {
    await prospect.signUp(
      subjectOf(),
      name,
      { publicationName: 'ERASED_NAME', tagline: 'GONE', byline: 'GONE' },
      'gone@example.test'
    );
    const tenantId = (await storedFor(name))?.tenant_id;
    if (tenantId === undefined) throw new Error('the sign-up left no row');
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      tenantId,
    ]);
    expect(await owner.recordKeyDestroyed(tenantId)).toBe(true);
    return storedFor(name);
  }

  it('leaves neither on the row, and leaves another tenant’s alone', async () => {
    const other = await storedFor('words-both');
    const erased = await wordsAfterErasure('words-erased');
    expect(erased).toMatchObject({ publication_name: null, tagline: null, byline: null });
    expect(await owner.signupAddressOf(erased?.tenant_id ?? '')).toBeUndefined();
    expect(await storedFor('words-both')).toEqual(other);
  });

  it('with the step cut from the function, the words stay: the test above would be red', async () => {
    const kept = await withFunctionChanged(
      fx.admin,
      'portal.erase_tenant_history(uuid)',
      [
        [
          'SET publication_name = NULL, tagline = NULL',
          'SET publication_name = t.publication_name',
          1,
        ],
      ],
      () => wordsAfterErasure('words-kept')
    );
    expect(kept?.publication_name).toBe('ERASED_NAME');
  });
});
