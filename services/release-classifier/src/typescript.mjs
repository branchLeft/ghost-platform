// TypeScript migrations. Types are removed by Node's own stripper in strip mode
// (`module.stripTypeScriptTypes`), which refuses what it cannot strip without
// changing meaning (enum, namespace, parameter properties, `export =`). Removed
// text is blanked, so every name keeps its offset in the stripped text.
//
// No package is installed for this: the stripper ships with Node, and the
// classifier's pinned Node is the one that runs it. Node 24 prints an
// ExperimentalWarning on first use, on stderr; the verdict is on stdout.

import { stripTypeScriptTypes } from 'node:module';
import { parseModule } from './grammar.mjs';

export const UNSUPPORTED = 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX';

// Throws the stripper's own error: UNSUPPORTED for a form strip mode refuses,
// anything else for a file that is not TypeScript.
export function stripTypes(source) {
  return stripTypeScriptTypes(source, { mode: 'strip' });
}

// The fields that describe where a node sits, or how it was written, rather than
// what it does. Two trees that differ only in these hold the same program.
const POSITION_AND_TEXT = new Set(['start', 'end', 'loc', 'range', 'raw', 'sourceType']);

// The two ways a module binds a name and exports its value are one meaning each:
// `const { a } = require('m')` and `import { a } from 'm'`, `module.exports = E` and
// `export default E`. Both forms are rewritten to one node, so a .js and a .ts that
// differ only in these are equal. Any other statement is left as it is.
function importEntries(stmt) {
  if (stmt.type === 'ImportDeclaration') {
    const source = stmt.source.value;
    return stmt.specifiers.map((s) => {
      // `import * as x` binds the module as `const x = require(M)` does, for the reads a
      // migration makes of it; both are one entry.
      if (s.type === 'ImportDefaultSpecifier' || s.type === 'ImportNamespaceSpecifier') {
        return { source, kind: 'default', local: s.local.name };
      }
      if (s.type === 'ImportSpecifier') {
        const imported = s.imported.type === 'Identifier' ? s.imported.name : s.imported.value;
        return { source, kind: 'named', imported, local: s.local.name };
      }
      return { source, kind: s.type };
    });
  }
  if (stmt.type !== 'VariableDeclaration') return null;
  const entries = [];
  for (const d of stmt.declarations) {
    const init = d.init;
    // `require(M).default` is what a default import of a CommonJS module compiles to.
    const req =
      init?.type === 'MemberExpression' && !init.computed && init.property.name === 'default'
        ? init.object
        : init;
    const isRequire =
      req?.type === 'CallExpression' &&
      req.callee.type === 'Identifier' &&
      req.callee.name === 'require' &&
      req.arguments.length === 1 &&
      req.arguments[0].type === 'Literal' &&
      typeof req.arguments[0].value === 'string';
    if (!isRequire) return null;
    const source = req.arguments[0].value;
    if (d.id.type === 'Identifier') {
      entries.push({ source, kind: 'default', local: d.id.name });
    } else if (d.id.type === 'ObjectPattern' && req === init) {
      for (const p of d.id.properties) {
        if (p.type !== 'Property' || p.computed || p.key.type !== 'Identifier') return null;
        if (p.value.type !== 'Identifier') return null;
        // `{ default: X } = require(M)` binds what `import X from M` binds.
        if (p.key.name === 'default') {
          entries.push({ source, kind: 'default', local: p.value.name });
        } else {
          entries.push({ source, kind: 'named', imported: p.key.name, local: p.value.name });
        }
      }
    } else {
      return null;
    }
  }
  return entries;
}

const isModuleExports = (s) =>
  s.type === 'ExpressionStatement' &&
  s.expression.type === 'AssignmentExpression' &&
  s.expression.operator === '=' &&
  s.expression.left.type === 'MemberExpression' &&
  !s.expression.left.computed &&
  s.expression.left.object.type === 'Identifier' &&
  s.expression.left.object.name === 'module' &&
  s.expression.left.property.name === 'exports';

function normalizeBody(body) {
  const imports = [];
  const rest = [];
  for (const s of body) {
    const entries = importEntries(s);
    if (entries !== null) {
      imports.push(...entries);
      continue;
    }
    if (s.type === 'ExportDefaultDeclaration') {
      rest.push({ type: 'ModuleValue', expression: s.declaration });
    } else if (isModuleExports(s)) {
      rest.push({ type: 'ModuleValue', expression: s.expression.right });
    } else {
      rest.push(s);
    }
  }
  if (imports.length === 0) return rest;
  // Order is not meaning for bindings: a sorted set, without repeats.
  const keys = [...new Set(imports.map((e) => JSON.stringify(e)))].sort();
  return [{ type: 'Imports', items: keys.map((k) => JSON.parse(k)) }, ...rest];
}

// The syntax tree as JSON with positions, raw text and source type removed, and the
// module forms above rewritten to one each.
export function canonicalTree(program) {
  return JSON.stringify({ type: 'Program', body: normalizeBody(program.body) }, (key, value) => {
    if (POSITION_AND_TEXT.has(key)) return undefined;
    if (typeof value === 'bigint') return `${value}n`;
    return value;
  });
}

// The program a migration's text stands for: a script for .js, a module for .ts
// once its types are gone. Throws if the text is not syntax of either.
export function programOf(source, kind) {
  if (kind === 'ts') return parseModule(stripTypes(source), { module: true });
  return parseModule(source);
}

// Two files of different kinds (a .js in one release, a .ts in the next) hold the
// same migration when their trees are equal once types, positions and text are
// removed. Anything that does not parse is not the same.
// An import that binds no name (`import 'm'`, `import {} from 'm'`, or an import whose
// only specifiers were type-only and are now blank) runs the module for its effect. The
// canonical form keeps no such entry, so it is never equal to anything: the file is new.
const bindsNoName = (program) =>
  program.body.some((s) => s.type === 'ImportDeclaration' && s.specifiers.length === 0);

export function sameMeaning(prev, next) {
  try {
    const a = programOf(prev.source, prev.kind);
    const b = programOf(next.source, next.kind);
    if (bindsNoName(a) || bindsNoName(b)) return false;
    return canonicalTree(a) === canonicalTree(b);
  } catch {
    return false;
  }
}
