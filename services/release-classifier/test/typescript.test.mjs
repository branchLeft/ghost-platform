import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifySource } from '../src/classify.mjs';
import { classifyStep, classifySteps } from '../src/steps.mjs';
import { sameMeaning } from '../src/typescript.mjs';

// Each fixture is cut from a real TypeScript migration of TryGhost/Ghost (the origin
// is named beside it), or is a hostile twin of a form that migration uses. The
// origins are the migration folder and file in ghost/core/server/data/migrations/versions.

const verdict = (src) => {
  const out = classifySource(src, 'ts');
  return {
    fast: Object.values(out).every((reasons) => reasons.length === 0),
    out,
  };
};

// ---- accepted: the forms the release tree shows ----

// origin: 6.81/2026-12-02-16-25-09-add-posts-segments-table.ts (export default of addTable)
const ACCEPT_EXPORT_DEFAULT_TABLE = `import { addTable } from '../../utils';

export default addTable('posts_segments', {
  post_id: {
    type: 'string',
    maxlength: 24,
    nullable: false,
    references: 'posts.id',
    cascadeDelete: true,
  },
  '@@PRIMARY_KEY@@': ['post_id', 'segment_slug'],
});
`;

// origin: 6.80/2026-11-26-01-02-13-add-slug-to-segments.ts (export default of a column)
const ACCEPT_EXPORT_DEFAULT_COLUMN = `import { createAddColumnMigration } from '../../utils';

export default createAddColumnMigration(
  'segments',
  'slug',
  {
    type: 'string',
    maxlength: 191,
    nullable: true,
    pattern: '^[a-z0-9]+(-[a-z0-9]+)*$',
  },
  { algorithm: 'auto' },
);
`;

// origin: 6.79/2026-11-18-03-20-26-backfill-credential-accounts.ts (import type, annotations, knex handle)
const ACCEPT_TYPED_UP_DOWN = `import logging from '@tryghost/logging';
import { createTransactionalMigration } from '../../utils';
import type { Knex } from 'knex';

export default createTransactionalMigration(
  async function up(knex: Knex) {
    const users: { id: string }[] = await knex('users').where('id', 'x');
    logging.info('Backfilled credential accounts');
  },
  async function down(knex: Knex) {
    logging.info('Nothing to undo');
  },
);
`;

// origin: 6.84/2026-12-12-20-21-48-add-explore-signing-key-settings.ts (a typed value, `as` and an addSetting call)
const ACCEPT_ASSERTION = `import { addSetting, combineTransactionalMigrations } from '../../utils';

const value = null as string | null;

export default combineTransactionalMigrations(
  addSetting({ key: 'explore_next_private_key', value, type: 'string', group: 'core' }),
);
`;

// origin: 5.102/2024-12-02-17-48-40-add-index-redirects-from.ts (the `import * as` form, here of a known module)
const ACCEPT_NAMESPACE_IMPORT = `import * as logging from '@tryghost/logging';
import { createTransactionalMigration } from '../../utils';

export default createTransactionalMigration(
  async function up(knex) {
    logging.info('Up');
  },
  async function down(knex) {
    logging.info('Down');
  },
);
`;

// origin: 6.79/2026-11-18-03-20-26 with a destructive call at its core. A `del()` with no
// argument is data-delete, and an assertion does not hide it.
const HOSTILE_ASSERTION_HIDES_DEL = `import { createTransactionalMigration } from '../../utils';

export default createTransactionalMigration(
  async function up(knex: Knex) {
    await (knex('members') as any).del();
  },
  async function down(knex: Knex) {},
);
`;

// An import renamed to an allowed name: removeSetting imported as addSetting.
const HOSTILE_RENAMED_IMPORT = `import { removeSetting as addSetting } from '../../utils';

export default addSetting({ key: 'x' });
`;

// A dynamic import of the helpers, inside an otherwise fast-path migration.
const HOSTILE_DYNAMIC_IMPORT = `import { createTransactionalMigration } from '../../utils';

export default createTransactionalMigration(
  async function up(knex: Knex) {
    await import('../../utils');
  },
  async function down(knex: Knex) {},
);
`;

// A re-export of a known module's binding.
const HOSTILE_REEXPORT = `export { addSetting } from '../../utils';
`;

// A default export of a destructive call (removeSetting, imported from a known module).
const HOSTILE_DEFAULT_EXPORT_DESTRUCTIVE = `import { removeSetting } from '../../utils';

export default removeSetting({ key: 'x' });
`;

// A default export of a call whose name is not on the allowlist, so it is refused.
const HOSTILE_DEFAULT_EXPORT_UNKNOWN_CALL = `export default dropEverything('members');
`;

// A wrapper that drops tables, imported by name: irreversible, and not an allowed import.
const HOSTILE_DROP_TABLES_IMPORT = `import { dropTables } from '../../utils';

export default dropTables(['members']);
`;

test('accepted: the export default and typed forms classify as fast-path', () => {
  for (const [name, src] of [
    ['export default addTable', ACCEPT_EXPORT_DEFAULT_TABLE],
    ['export default column', ACCEPT_EXPORT_DEFAULT_COLUMN],
    ['typed up/down with import type', ACCEPT_TYPED_UP_DOWN],
    ['as assertion and addSetting', ACCEPT_ASSERTION],
    ['import * of a known module', ACCEPT_NAMESPACE_IMPORT],
  ]) {
    const { fast, out } = verdict(src);
    assert.equal(fast, true, `${name}: ${JSON.stringify(out)}`);
  }
});

test('hostile twins: each form has a refusal, and a destructive hit where one exists', () => {
  const cases = [
    ['assertion hides a del()', HOSTILE_ASSERTION_HIDES_DEL, 'contracting', 'data-delete'],
    [
      'renamed import of a destructive helper',
      HOSTILE_RENAMED_IMPORT,
      'destructive',
      'remove-setting',
    ],
    ['dynamic import', HOSTILE_DYNAMIC_IMPORT, 'unclassified', 'import'],
    ['re-export', HOSTILE_REEXPORT, 'unclassified', 'ExportNamedDeclaration'],
    [
      'default export of a destructive call',
      HOSTILE_DEFAULT_EXPORT_DESTRUCTIVE,
      'destructive',
      'remove-setting',
    ],
    [
      'default export of an unknown call',
      HOSTILE_DEFAULT_EXPORT_UNKNOWN_CALL,
      'unclassified',
      'dropEverything',
    ],
    ['imported wrapper that drops tables', HOSTILE_DROP_TABLES_IMPORT, 'irreversible', 'wrapper'],
  ];
  for (const [name, src, cls, rule] of cases) {
    const { fast, out } = verdict(src);
    assert.equal(fast, false, name);
    assert.ok(
      out[cls].includes(rule) || out[cls].some((r) => r === rule || r.endsWith(rule)),
      `${name}: expected ${cls} ${rule}, got ${JSON.stringify(out)}`
    );
  }
});

test('an import of a module that is not known is refused, whatever the form', () => {
  // Each file is otherwise valid: only the module is the reason it is refused.
  for (const src of [
    "import { z } from 'zod';\nexport default z;",
    "import ObjectID from 'bson-objectid';\nexport default ObjectID;",
    "import crypto from 'node:crypto';\nexport default crypto;",
    "import * as logging from 'winston';\nexport default logging;",
  ]) {
    assert.equal(verdict(src).fast, false, src);
  }
});

test('forms strip mode refuses are refused as ts-unsupported, never guessed', () => {
  const refused = {
    'export =': 'const f = 1;\nexport = f;\n',
    enum: 'enum Kind { A }\nexport default 1;\n',
    namespace: 'namespace N { export const a = 1 }\nexport default 1;\n',
    'parameter property': 'class C { constructor(private a: number) {} }\nexport default 1;\n',
  };
  for (const [name, src] of Object.entries(refused)) {
    assert.deepEqual(classifySource(src, 'ts').unclassified, ['ts-unsupported'], name);
  }
});

test('a top-level await is refused in a migration, whatever the file kind', () => {
  const src = "await knex('members').where('id', 1);\nexport default addSetting({ key: 'x' });";
  assert.ok(classifySource(src, 'ts').unclassified.includes('await'));
});

test('a .ts source with a syntax error is unclassified, not a verdict', () => {
  assert.deepEqual(classifySource('export default (;', 'ts').unclassified, ['syntax']);
});

// ---- the same meaning across .js and .ts ----

const JS_ADD_SETTING = `const { addSetting } = require('../../utils');
module.exports = addSetting({ key: 'x', value: null, type: 'string', group: 'core' });
`;
// The same migration as TypeScript: an import, an export default, a type annotation.
const TS_ADD_SETTING = `import { addSetting } from '../../utils';
export default addSetting({ key: 'x', value: null, type: 'string', group: 'core' } as const);
`;
// The same, with a changed key: a different meaning.
const TS_ADD_SETTING_OTHER_KEY = `import { addSetting } from '../../utils';
export default addSetting({ key: 'y', value: null, type: 'string', group: 'core' });
`;
// `require(M).default` is a default import of a CommonJS module.
const JS_DEFAULT_REQUIRE = `const ObjectId = require('bson-objectid').default;
module.exports = { async up() {}, async down() {} };
`;
const TS_DEFAULT_IMPORT = `import ObjectId from 'bson-objectid';
export default { async up() {}, async down() {} };
`;

test('sameMeaning: a .js and a .ts with equal trees are the same, a changed one is not', () => {
  assert.equal(
    sameMeaning({ kind: 'js', source: JS_ADD_SETTING }, { kind: 'ts', source: TS_ADD_SETTING }),
    true
  );
  assert.equal(
    sameMeaning(
      { kind: 'js', source: JS_ADD_SETTING },
      { kind: 'ts', source: TS_ADD_SETTING_OTHER_KEY }
    ),
    false
  );
  assert.equal(
    sameMeaning(
      { kind: 'js', source: JS_DEFAULT_REQUIRE },
      { kind: 'ts', source: TS_DEFAULT_IMPORT }
    ),
    true
  );
  // Text that does not parse is not the same as anything.
  assert.equal(
    sameMeaning({ kind: 'js', source: '(' }, { kind: 'ts', source: TS_ADD_SETTING }),
    false
  );
});

const tree = (files) =>
  files.map(([path, kind, source]) => ({ folder: path.split('/')[0], path, kind, source }));

test('a migration renamed from .js to .ts with the same meaning is not new', () => {
  const step = classifyStep({
    from: 'v6.78.0',
    to: 'v6.79.0',
    previous: tree([['5.3/a.js', 'js', JS_ADD_SETTING]]),
    next: tree([['5.3/a.ts', 'ts', TS_ADD_SETTING]]),
  });
  assert.equal(step.newFiles, 0);
  assert.equal(step.class, 'reversible');
});

test('a .js renamed to .ts with a changed meaning is new and read', () => {
  const step = classifyStep({
    from: 'v6.78.0',
    to: 'v6.79.0',
    previous: tree([['5.3/a.js', 'js', JS_ADD_SETTING]]),
    next: tree([['5.3/a.ts', 'ts', TS_ADD_SETTING_OTHER_KEY]]),
  });
  assert.equal(step.newFiles, 1);
});

test('a .ts edited in the same kind is read again', () => {
  const step = classifyStep({
    from: 'v6.78.0',
    to: 'v6.79.0',
    previous: tree([['5.3/a.ts', 'ts', TS_ADD_SETTING]]),
    next: tree([['5.3/a.ts', 'ts', TS_ADD_SETTING + '\n// edited\n']]),
  });
  assert.equal(step.newFiles, 1);
});

test('two files for one migration, a .js and a .ts, are an error, never a verdict', () => {
  assert.throws(
    () =>
      classifyStep({
        from: 'v6.78.0',
        to: 'v6.79.0',
        previous: tree([['5.3/a.js', 'js', JS_ADD_SETTING]]),
        next: tree([
          ['5.3/a.js', 'js', JS_ADD_SETTING],
          ['5.3/a.ts', 'ts', TS_ADD_SETTING],
        ]),
      }),
    /two files for one migration/
  );
});

test('a .ts added in a new folder is read, and a forward-only form in it is forward-only', () => {
  const result = classifySteps({
    releases: [
      { tag: 'v6.78.0', migrations: tree([['6.78/a.js', 'js', JS_ADD_SETTING]]) },
      {
        tag: 'v6.79.0',
        migrations: tree([
          ['6.78/a.ts', 'ts', TS_ADD_SETTING],
          ['6.79/b.ts', 'ts', HOSTILE_RENAMED_IMPORT],
        ]),
      },
    ],
  });
  assert.equal(result.class, 'forward-only');
  assert.equal(result.steps[0].newFiles, 1);
});
