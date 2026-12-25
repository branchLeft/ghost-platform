import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_MARKER,
  checkContract,
  compareContract,
  expectedColumns,
  liveColumns,
  parseOldSchemaOutput,
  schemaTablesOf,
  inDevelopmentOf,
} from './contract.mjs';

const col = (table, column, extra = {}) => ({
  table,
  column,
  nullable: true,
  hasDefault: false,
  generated: false,
  ...extra,
});
const req = { nullable: false };
const withDefault = { nullable: false, hasDefault: true };

// What the measured break looked like: the old image's email_batches table, and
// the same table after the release that renamed provider_id.
const oldSchema = {
  posts: { id: { nullable: false } },
  users: { id: { nullable: false } },
  settings: { id: { nullable: false } },
  email_batches: {
    id: { type: 'string', nullable: false, primary: true },
    email_id: { type: 'string', nullable: false },
    provider_id: { type: 'string', nullable: true },
    fallback_sending_domain: { type: 'boolean', nullable: false, defaultTo: false },
    status: { type: 'string', nullable: false, defaultTo: 'pending' },
    '@@INDEXES@@': [['email_id']],
  },
};
// The tables every Ghost has, in every database row set below.
const CORE_ROWS = [col('posts', 'id', req), col('users', 'id', req), col('settings', 'id', req)];
const unmigratedRows = [
  ...CORE_ROWS,
  col('email_batches', 'id', req),
  col('email_batches', 'email_id', req),
  col('email_batches', 'provider_id'),
  col('email_batches', 'fallback_sending_domain', withDefault),
  col('email_batches', 'status', withDefault),
];
const migratedRows = [
  ...CORE_ROWS,
  col('email_batches', 'id', req),
  col('email_batches', 'email_id', req),
  col('email_batches', 'mailgun_message_id'),
  col('email_batches', 'fallback_sending_domain', withDefault),
  col('email_batches', 'status', withDefault),
];

describe('the measured break', () => {
  it('is found: the old image writes provider_id and the migrated table has no such column', () => {
    const findings = checkContract(oldSchema, unmigratedRows, migratedRows);
    assert.deepEqual(
      findings.map((f) => [f.kind, f.table, f.column]),
      [['missing-column', 'email_batches', 'provider_id']]
    );
    assert.match(findings[0].text, /email_batches\.provider_id/);
  });

  it('CONTROL: the same schema against a database that was never migrated has no findings', () => {
    assert.deepEqual(checkContract(oldSchema, unmigratedRows, unmigratedRows), []);
  });

  it('does not read the table metadata key as a column', () => {
    const expected = expectedColumns(oldSchema);
    assert.equal(expected.get('email_batches').has('@@INDEXES@@'), false);
  });
});

describe('what else breaks the old code', () => {
  const schema = { posts: { id: {}, title: {} }, users: { id: {} }, settings: { id: {} } };
  const base = [...CORE_ROWS, col('posts', 'title', req)];

  it('a dropped table', () => {
    // The old image also uses tags here; the core tables stay, so only tags is gone.
    const findings = checkContract({ ...schema, tags: { id: {} } }, base, base);
    assert.deepEqual(
      findings.map((f) => f.kind),
      ['missing-table']
    );
  });

  it('a new column that is not null with no default', () => {
    const findings = checkContract(schema, base, [...base, col('posts', 'slug_v2', req)]);
    assert.deepEqual(
      findings.map((f) => [f.kind, f.column]),
      [['unknown-required-column', 'slug_v2']]
    );
  });

  it('a new column with a default, nullable, or generated is harmless', () => {
    const after = [
      ...base,
      col('posts', 'with_default', withDefault),
      col('posts', 'optional'),
      col('posts', 'auto', { nullable: false, generated: true }),
    ];
    assert.deepEqual(checkContract(schema, base, after), []);
  });

  it('a column the old image could omit that the migration made required', () => {
    const lax = { posts: { id: {}, note: {} }, users: { id: {} }, settings: { id: {} } };
    const before = [...CORE_ROWS, col('posts', 'note')];
    const after = [...CORE_ROWS, col('posts', 'note', req)];
    assert.deepEqual(
      checkContract(lax, before, after).map((f) => f.kind),
      ['column-now-required']
    );
    const afterWithDefault = [...CORE_ROWS, col('posts', 'note', withDefault)];
    assert.deepEqual(checkContract(lax, before, afterWithDefault), []);
  });

  it('CONTROL: a column the schema file leaves implicit but the database has always required is no change', () => {
    // The shape of Ghost's brute table: the schema file gives no nullable key and
    // the database column is not null from the start. A check that read the
    // schema file alone called every such column a finding on an unchanged image.
    const brute = {
      brute: { key: {}, count: {} },
      posts: { id: {} },
      users: { id: {} },
      settings: { id: {} },
    };
    const rows = [...CORE_ROWS, col('brute', 'key', req), col('brute', 'count', req)];
    assert.deepEqual(checkContract(brute, rows, rows), []);
  });

  it('a column the database has always required and the old image does not know is no change', () => {
    const rows = [...base, col('posts', 'legacy', req)];
    assert.deepEqual(checkContract(schema, rows, rows), []);
  });

  it('ignores tables the old image has never heard of', () => {
    assert.deepEqual(checkContract(schema, base, [...base, col('brand_new', 'id', req)]), []);
  });

  it('lists every finding, in a stable order', () => {
    const after = [
      col('posts', 'zzz', req),
      col('posts', 'aaa', req),
      col('users', 'id', req),
      col('settings', 'id', req),
    ];
    const findings = compareContract(
      expectedColumns(schema),
      liveColumns(base),
      liveColumns(after)
    );
    assert.deepEqual(
      findings.map((f) => `${f.kind}:${f.column}`),
      [
        'missing-column:id',
        'missing-column:title',
        'unknown-required-column:aaa',
        'unknown-required-column:zzz',
      ]
    );
  });
});

describe('tables a production database never creates', () => {
  // Ghost 6.76.0 lists these in schema.js and in IN_DEVELOPMENT_TABLES; knex-migrator
  // creates them only in development and testing.
  const schema = {
    posts: { id: {} },
    users: { id: {} },
    settings: { id: {} },
    user_accounts: { id: {}, user_id: {} },
  };
  const rows = [...CORE_ROWS];

  it('an absent in-development table raises no finding', () => {
    assert.deepEqual(checkContract(schema, rows, rows, ['user_accounts']), []);
  });

  it('CONTROL: the same table, not listed as in development, is missing', () => {
    assert.deepEqual(
      checkContract(schema, rows, rows).map((f) => [f.kind, f.table]),
      [['missing-table', 'user_accounts']]
    );
  });

  it('only the named tables are excused', () => {
    assert.deepEqual(
      checkContract({ ...schema, tags: { id: {} } }, rows, rows, ['user_accounts']).map(
        (f) => f.table
      ),
      ['tags']
    );
  });

  it('refuses an in-development list that is not an array', () => {
    assert.throws(() => expectedColumns(schema, 'user_accounts'), /not an array/);
  });
});

describe('the old image output', () => {
  // The raw modules as the image prints them. 6.78 exports the tables at the top
  // level (module.exports); 6.85 is compiled from TypeScript, so they sit under default.
  const tables = { posts: { id: {} }, users: { id: {} }, settings: { id: {} } };
  const devList = ['user_two_factors'];
  const topLevel = { schema: tables, inDevelopmentModule: { IN_DEVELOPMENT_TABLES: devList } };
  const underDefault = {
    schema: { __proto_marker__: 0, default: tables },
    inDevelopmentModule: { default: { IN_DEVELOPMENT_TABLES: devList } },
  };
  delete underDefault.schema.__proto_marker__;
  const out = (raw, prefix = '') => `${prefix}${SCHEMA_MARKER}${JSON.stringify(raw)}`;

  it('is read past a log line Ghost writes to stdout first', () => {
    // CI: loading in-development.js made Ghost's logger print "[2026-11-13 ..." ahead of the JSON.
    const parsed = parseOldSchemaOutput(out(topLevel, '[2026-11-13 20:12:26] INFO Config loaded'));
    assert.deepEqual(parsed, { tables, inDevelopment: devList });
  });

  it('reads the tables and the in-development list from the top level (6.78 shape)', () => {
    assert.deepEqual(parseOldSchemaOutput(out(topLevel)), { tables, inDevelopment: devList });
  });

  it('reads the tables and the in-development list only under default (6.85 shape)', () => {
    assert.deepEqual(parseOldSchemaOutput(out(underDefault)), { tables, inDevelopment: devList });
  });

  it('reads the tables when the module names them at the top and again under default', () => {
    const both = {
      schema: { ...tables, default: tables },
      inDevelopmentModule: topLevel.inDevelopmentModule,
    };
    assert.deepEqual(parseOldSchemaOutput(out(both)), {
      tables: both.schema,
      inDevelopment: devList,
    });
  });

  it('reads an image with no in-development module as an empty list, and only then', () => {
    assert.deepEqual(parseOldSchemaOutput(out({ schema: tables, inDevelopmentModule: null })), {
      tables,
      inDevelopment: [],
    });
  });

  it('refuses output with no marker', () => {
    assert.throws(() => parseOldSchemaOutput(JSON.stringify(topLevel)), /printed no schema/);
  });

  it('refuses a module that holds no tables at the top or under default', () => {
    assert.throws(
      () => parseOldSchemaOutput(out({ schema: { default: 'x' }, inDevelopmentModule: null })),
      /holds no tables/
    );
  });

  it('refuses an in-development module that holds no list, or an empty one', () => {
    assert.throws(
      () => parseOldSchemaOutput(out({ schema: tables, inDevelopmentModule: {} })),
      /holds no IN_DEVELOPMENT_TABLES list/
    );
    assert.throws(
      () =>
        parseOldSchemaOutput(
          out({ schema: tables, inDevelopmentModule: { IN_DEVELOPMENT_TABLES: [] } })
        ),
      /empty IN_DEVELOPMENT_TABLES list/
    );
  });

  it('refuses a schema that lacks a table every Ghost has, read from the wrong place', () => {
    // The 6.85 failure this guards: the tables read from the module object itself gave one table, `default`.
    assert.throws(
      () => expectedColumns({ default: tables }, []),
      /lacks posts, a table every Ghost has/
    );
  });

  it('the shape readers accept only the two shapes', () => {
    assert.deepEqual(schemaTablesOf({ posts: {}, users: {}, settings: {} }).posts, {});
    assert.deepEqual(schemaTablesOf({ default: tables }), tables);
    assert.throws(() => schemaTablesOf(null), /not an object/);
    assert.deepEqual(inDevelopmentOf(null), []);
    assert.deepEqual(inDevelopmentOf({ default: { IN_DEVELOPMENT_TABLES: ['a'] } }), ['a']);
  });
});

describe('input it cannot trust', () => {
  it('refuses a schema that is not an object of tables, or has none', () => {
    for (const bad of [null, [], 'x', 3, {}]) {
      assert.throws(() => expectedColumns(bad), /schema/, `input ${JSON.stringify(bad)}`);
    }
    assert.throws(() => expectedColumns({ posts: 'x', users: {}, settings: {} }), /not an object/);
  });

  it('refuses a database that reports no columns, which would make every table "missing" or none', () => {
    assert.throws(() => liveColumns([]), /no columns/);
  });
});
