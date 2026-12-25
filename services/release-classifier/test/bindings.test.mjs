import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifySource } from '../src/classify.mjs';
import { classifyStep } from '../src/steps.mjs';
import { sameMeaning } from '../src/typescript.mjs';

// Six inputs from review: three imports that bind no value name, and three NOT NULL
// column definitions the reader passed as not-required.

const JS_ADD_SETTING = `const { addSetting } = require('../../utils');
module.exports = addSetting({ key: 'x', value: null, type: 'string', group: 'core' });
`;
const TS_ADD_SETTING = `import { addSetting } from '../../utils';
export default addSetting({ key: 'x', value: null, type: 'string', group: 'core' } as const);
`;
const tree = (files) =>
  files.map(([path, kind, source]) => ({ folder: path.split('/')[0], path, kind, source }));

// ---- imports that bind no name ----

const IMPORTS = {
  'bare side-effect import': "import '../../../schema/drop-all';\n",
  'empty named import': "import {} from '../evil';\n",
  'type-only specifier (kept, not erased)': "import {type A} from './side-effect';\n",
};

for (const [name, line] of Object.entries(IMPORTS)) {
  test(`an added ${name} makes an otherwise equal .ts a new file`, () => {
    const next = line + TS_ADD_SETTING;
    assert.equal(
      sameMeaning({ kind: 'js', source: JS_ADD_SETTING }, { kind: 'ts', source: next }),
      false
    );
    const step = classifyStep({
      from: 'v6.78.0',
      to: 'v6.79.0',
      previous: tree([['5.3/a.js', 'js', JS_ADD_SETTING]]),
      next: tree([['5.3/a.ts', 'ts', next]]),
    });
    assert.equal(step.newFiles, 1);
  });

  test(`a new file with ${name} of an unknown module is refused`, () => {
    const out = classifySource(line + TS_ADD_SETTING, 'ts');
    assert.ok(
      out.unclassified.some((r) => r.startsWith('import')),
      JSON.stringify(out.unclassified)
    );
  });
}

// ---- NOT NULL column definitions that hide ----

const NOT_NULL = "{ type: 'string', maxlength: 191, nullable: false }";

const COLUMNS = {
  'parenthesised as-assertion': `import { createAddColumnMigration } from '../../utils';
export default createAddColumnMigration('t', 'c', (${NOT_NULL} as Column), { algorithm: 'auto' });
`,
  'definition held in a const': `import { createAddColumnMigration } from '../../utils';
const definition = ${NOT_NULL};
export default createAddColumnMigration('t', 'c', definition, { algorithm: 'auto' });
`,
  'helper imported under another name': `import { createAddColumnMigration as add } from '../../utils';
export default add('t', 'c', ${NOT_NULL}, {});
`,
};

for (const [name, src] of Object.entries(COLUMNS)) {
  test(`a NOT NULL column with no default, ${name}, is add-required-column`, () => {
    const out = classifySource(src, 'ts');
    assert.ok(out.schemaChange.includes('add-required-column'), JSON.stringify(out));
  });
}

test('control: a const definition that is nullable is not add-required-column', () => {
  const src = `import { createAddColumnMigration } from '../../utils';
const definition = { type: 'string', maxlength: 191, nullable: true };
export default createAddColumnMigration('t', 'c', definition, { algorithm: 'auto' });
`;
  assert.deepEqual(classifySource(src, 'ts').schemaChange, []);
});
