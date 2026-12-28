// Static reversibility classifier for a Ghost upgrade range. Reads migration
// source text only; nothing is executed. Rules and their rationale: ../README.md.
//
// Each file is parsed once by acorn; every rule reads its syntax tree, never the
// raw text.

import { compileFunction } from 'node:vm';
import { checkGrammar, FLAG_KEY, parseModule } from './grammar.mjs';
import { CALL_SITE_MODULES } from './allowlist.mjs';
import { stripTypes, UNSUPPORTED } from './typescript.mjs';

export { KNOWN_CALLS } from './allowlist.mjs';

// Open owner rulings on classification. Each class is routed by one constant, and
// the refused route (`consent`) is the safe default until the owner rules.
export const CONTRACTING_ROUTE = 'consent';
export const CONSTRAINT_ROUTE = 'consent';

// A name decides its class wherever it occurs as an identifier node: called,
// passed by reference, aliased, destructured, optionally chained or used as a
// property name. A string that spells one is data, not a hit.

// Refused: Ghost's flag (see FLAG_KEY), a helper that sets it, or the dropTables wrapper.
export const IRREVERSIBLE_RULES = Object.freeze([
  { name: 'helper', names: ['createIrreversibleMigration'] },
  { name: 'wrapper', names: ['dropTables'] },
]);

// Refused: data or structure removed with no way back from the migration.
// Also by node elsewhere: `del` not called with no argument, and `truncate`.
export const DESTRUCTIVE_RULES = Object.freeze([
  { name: 'delete-table', names: ['deleteTable'] },
  { name: 'recreate-table', names: ['recreateTable'] },
  { name: 'drop-development-copy', names: ['dropDevelopmentCopy'] },
  { name: 'remove-setting', names: ['removeSetting'] },
  { name: 'delete-call', names: ['delete'] },
]);

// Lossy, routed by CONTRACTING_ROUTE: drops a column, deletes rows, or removes
// permission rows. A rollback re-adds a column empty, and a delete loses rows.
// `data-delete`, a `.del()` with no argument, is read from the call directly.
export const CONTRACTING_RULES = Object.freeze([
  { name: 'drop-column', names: ['dropColumn', 'dropColumns', 'createDropColumnMigration'] },
  {
    name: 'remove-permission',
    names: ['removePermission', 'removePermissionFromRole', 'createRemovePermissionMigration'],
  },
]);

// Schema-only constraint drops, routed by CONSTRAINT_ROUTE, kept apart from data loss.
export const CONSTRAINT_RULES = Object.freeze([
  { name: 'drop-constraint', names: ['dropIndex', 'dropUnique', 'dropForeign'] },
]);

// Changes an existing column in place. The old image reads the old name or the old
// nullability, so a database restore is the only way back. Not part of the whole-range
// route above (its rollback runs); read by the per-step classifier in steps.mjs.
// `add-required-column` (addsRequiredColumn) is the same kind of hit, for a new column.
export const SCHEMA_CHANGE_RULES = Object.freeze([
  { name: 'rename-column', names: ['createRenameColumnMigration'] },
  { name: 'set-nullable', names: ['createSetNullableMigration'] },
]);

// Raw SQL spelled in a string or template. Destructive wherever it appears.
export const SQL_RULES = Object.freeze([
  { name: 'raw-drop-table', pattern: /\bDROP\s+TABLE\b/i },
  { name: 'raw-delete-from', pattern: /\bDELETE\s+FROM\b/i },
  { name: 'raw-truncate', pattern: /\btruncate\b/i },
]);

const RELEASE_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/;
const FOLDER_PATTERN = /^(\d+)\.(\d+)$/;

export function parseRelease(tag) {
  const m = RELEASE_PATTERN.exec(String(tag).trim());
  if (!m) throw new Error(`not a plain release tag: ${tag}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

// A migration folder such as "6.57" holds migrations for that minor line.
//
// createAddColumnMigration: a column that is not nullable and has no defaultTo cannot
// be inserted into by the previous image, which does not write it. Read here only in
// a definition written as an object literal in the call; a definition held in a
// variable is not read (see README, Release steps).
const ADD_COLUMN = 'createAddColumnMigration';
const keyOf = (p) => {
  if (p.computed) return null;
  if (p.key.type === 'Identifier') return p.key.name;
  return isString(p.key) ? p.key.value : null;
};
// Ghost's addTableColumn makes a column NOT NULL unless `nullable` is own-property
// `true`, so a definition with no `nullable` key is NOT NULL too. The definition is the
// third argument of createAddColumnMigration(table, column, definition, options); the
// options object is not read.
const DEFINITION_ARG = 2;
// The definition is read through parentheses, type assertions and a `const` of this file.
// Anything that is not then a plain object literal is refused, never passed.
const TYPE_WRAPPERS = new Set([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
]);
function resolveDefinition(node, consts) {
  let n = node;
  for (let hops = 0; hops < 16 && n; hops += 1) {
    if (TYPE_WRAPPERS.has(n.type)) n = n.expression;
    else if (n.type === 'Identifier' && consts.has(n.name)) n = consts.get(n.name);
    else break;
  }
  return n;
}

function addsRequiredColumn(call, consts) {
  const def = resolveDefinition(call.arguments[DEFINITION_ARG], consts);
  if (def?.type !== 'ObjectExpression') return true;
  let nullable;
  let hasDefault = false;
  for (const p of def.properties) {
    // A spread can hold a defaultTo or a nullable this reader cannot see. A spread is read
    // as absent, so it can only add to the refusal.
    if (p.type !== 'Property') continue;
    const k = keyOf(p);
    if (k === 'defaultTo') hasDefault = true;
    if (k === 'nullable') nullable = p.value;
  }
  const nullableTrue = nullable?.type === 'Literal' && nullable.value === true;
  return !nullableTrue && !hasDefault;
}
function parseFolder(name) {
  const m = FOLDER_PATTERN.exec(name);
  if (!m) throw new Error(`unrecognised migration folder: ${name}`);
  return [Number(m[1]), Number(m[2])];
}

function compareLines(a, b) {
  return a[0] - b[0] || a[1] - b[1];
}

// Inclusive at both ends. The pinned minor folder is included on purpose: a
// patch can add to it, and an exclusive bound would then fail open.
function inRange(line, from, to) {
  return (
    compareLines([from.major, from.minor], line) <= 0 &&
    compareLines(line, [to.major, to.minor]) <= 0
  );
}

const NAME_TABLE = new Map();
for (const [cls, rules] of [
  ['irreversible', IRREVERSIBLE_RULES],
  ['destructive', DESTRUCTIVE_RULES],
  ['contracting', CONTRACTING_RULES],
  ['constraint', CONSTRAINT_RULES],
  ['schemaChange', SCHEMA_CHANGE_RULES],
]) {
  for (const rule of rules) {
    for (const name of rule.names) {
      NAME_TABLE.set(name, [...(NAME_TABLE.get(name) ?? []), { cls, rule: rule.name }]);
    }
  }
}

// A migration is a few KB. Anything far past that is not read.
const MAX_SOURCE = 1_000_000;

// A no-op rollback in a file that also calls something destructive-looking. The
// rollback then restores nothing, so the removal cannot be undone.
const DESTRUCTIVE_WORD = /^(?:drop|delete|del|remove|truncate|discard|wipe|purge|recreate)\w*$/i;

// Visits every node of the tree, parent before child.
// `dead` nodes are visited with inDead set, and so is everything under them.
function walk(node, visit, dead = new Set(), inDead = false) {
  const isDead = inDead || dead.has(node);
  visit(node, isDead);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === 'object' && typeof child.type === 'string') {
        walk(child, visit, dead, isDead);
      }
    }
  }
}

const isFunction = (n) =>
  n?.type === 'FunctionDeclaration' ||
  n?.type === 'FunctionExpression' ||
  n?.type === 'ArrowFunctionExpression';
const destructiveName = (id) => id?.type === 'Identifier' && DESTRUCTIVE_WORD.test(id.name);
const isNamed = (n, name) => n?.type === 'Identifier' && n.name === name;
const isString = (n) => n?.type === 'Literal' && typeof n.value === 'string';
const isLogCall = (s) =>
  s.type === 'ExpressionStatement' &&
  s.expression.type === 'CallExpression' &&
  !s.expression.optional &&
  s.expression.callee.type === 'MemberExpression' &&
  !s.expression.callee.computed &&
  isNamed(s.expression.callee.object, 'logging') &&
  s.expression.callee.property.type === 'Identifier';

// The function a `down` is bound to, as a declaration, a key, a variable or an
// assignment, else null.
function downFunction(n) {
  switch (n.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
      return isNamed(n.id, 'down') ? n : null;
    case 'Property':
      return !n.computed && isNamed(n.key, 'down') ? n.value : null;
    case 'VariableDeclarator':
      return isNamed(n.id, 'down') ? n.init : null;
    case 'AssignmentExpression': {
      const l = n.left;
      const named =
        isNamed(l, 'down') ||
        (l.type === 'MemberExpression' && !l.computed && isNamed(l.property, 'down'));
      return n.operator === '=' && named ? n.right : null;
    }
    default:
      return null;
  }
}

// Class hits and the no-op rollback, read from the tree. Comments are never
// nodes, and a string is read only as raw SQL or as the path of a `require`.
// Top-level `const name = init`, by name, for the definition read above.
function constInits(program) {
  const consts = new Map();
  for (const s of program.body) {
    if (s.type !== 'VariableDeclaration' || s.kind !== 'const') continue;
    for (const d of s.declarations) {
      if (d.id.type === 'Identifier' && d.init) consts.set(d.id.name, d.init);
    }
  }
  return consts;
}

// Top-level local names that stand for an exported helper: a renamed import
// (`import { createAddColumnMigration as add }`), a renamed require pattern, and a
// `const add = createAddColumnMigration` alias. Maps local name to the exported name.
function helperAliases(program) {
  const aliases = new Map();
  const resolve = (name) => aliases.get(name) ?? name;
  for (const s of program.body) {
    if (s.type === 'ImportDeclaration') {
      for (const sp of s.specifiers) {
        if (sp.type === 'ImportSpecifier') {
          const imported = sp.imported.type === 'Identifier' ? sp.imported.name : sp.imported.value;
          aliases.set(sp.local.name, imported);
        }
      }
    } else if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations) {
        if (d.id.type === 'ObjectPattern') {
          for (const p of d.id.properties) {
            if (
              p.type === 'Property' &&
              !p.computed &&
              p.key.type === 'Identifier' &&
              p.value.type === 'Identifier'
            ) {
              aliases.set(p.value.name, p.key.name);
            }
          }
        } else if (d.id.type === 'Identifier' && d.init?.type === 'Identifier') {
          aliases.set(d.id.name, resolve(d.init.name));
        }
      }
    }
  }
  return aliases;
}

const isModuleExports = (n) =>
  n?.type === 'MemberExpression' &&
  !n.computed &&
  isNamed(n.object, 'module') &&
  isNamed(n.property, 'exports');
// `exports.down` or `module.exports.down` as an assignment target.
const isExportsDown = (l) =>
  l?.type === 'MemberExpression' &&
  !l.computed &&
  isNamed(l.property, 'down') &&
  (isNamed(l.object, 'exports') || isModuleExports(l.object));

// A name as a call argument or export value: the identifier, or a function of that name.
const namedAs = (n, name) =>
  isNamed(n, name) ||
  ((n?.type === 'FunctionExpression' || n?.type === 'FunctionDeclaration') && isNamed(n.id, name));
const isUndoValue = (n) =>
  n?.type === 'Identifier' ||
  n?.type === 'FunctionExpression' ||
  n?.type === 'ArrowFunctionExpression';

// The undo of a module's export value, added to `undo`. The property key that spells it is
// added to `keep`, which the mention check does not read. Only these forms are an undo:
//   module.exports = { up, down }         a `down` property holding a plain value
//   module.exports = build(up, down)      a `down` argument after an `up` argument
//   module.exports = build({ up, down })  the same, inside an object argument
// Anything else is read.
function undoOfExport(value, undo, keep) {
  if (value?.type === 'ObjectExpression') {
    for (const p of value.properties) {
      if (p.type === 'Property' && !p.computed && keyOf(p) === 'down' && isUndoValue(p.value)) {
        undo.add(p.value);
        keep.add(p.key);
      }
    }
  } else if (value?.type === 'CallExpression') {
    const args = value.arguments;
    const upAt = args.findIndex((a) => namedAs(a, 'up'));
    args.forEach((a, i) => {
      if (a.type === 'ObjectExpression') undoOfExport(a, undo, keep);
      else if (upAt >= 0 && i > upAt && namedAs(a, 'down')) undo.add(a);
    });
  }
}

// Whether `down` is spelled anywhere outside the undo and `keep`: as an identifier, or as a
// string. Then the undo cannot be told apart from code that uses it, so nothing is undone.
function spellsDown(node, undo, keep) {
  if (undo.has(node) || keep.has(node)) return false;
  if (node.type === 'Identifier' && node.name === 'down') return true;
  if (node.type === 'Literal' && node.value === 'down') return true;
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (
        child !== null &&
        typeof child === 'object' &&
        typeof child.type === 'string' &&
        spellsDown(child, undo, keep)
      ) {
        return true;
      }
    }
  }
  return false;
}

// Identifiers that code reads: not a non-computed member name, nor a property key that is
// not a shorthand. A dead node is not read unless `force` names it as the root to read.
function liveNames(node, dead, out, force = false) {
  if (!force && dead.has(node)) return;
  if (node.type === 'Identifier') {
    out.add(node.name);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (node.type === 'MemberExpression' && !node.computed && key === 'property') continue;
    if (node.type === 'Property' && !node.computed && key === 'key' && node.key !== node.value) {
      continue;
    }
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === 'object' && typeof child.type === 'string') {
        liveNames(child, dead, out);
      }
    }
  }
}

// The top-level functions that the names reach, each one's names read in turn. A function
// is reached once; `dead` holds nodes that are never read as a root's children.
function reached(seeds, bindings, dead) {
  const names = new Set(seeds);
  const queue = [...seeds];
  const nodes = new Set();
  while (queue.length > 0) {
    for (const node of bindings.get(queue.pop()) ?? []) {
      if (nodes.has(node)) continue;
      nodes.add(node);
      const found = new Set();
      liveNames(node, dead, found, true);
      for (const f of found) {
        if (!names.has(f)) {
          names.add(f);
          queue.push(f);
        }
      }
    }
  }
  return nodes;
}

// The nodes not read as live code, and only these: the undo, and each top-level non-exported
// function that the undo names and no other code names. A removal under any other node is
// read. An undo that `down` is spelled outside of is not an undo: nothing is skipped.
function deadRoots(program) {
  const undo = new Set();
  const keep = new Set();
  const bindings = new Map();
  const bind = (name, node) => bindings.set(name, [...(bindings.get(name) ?? []), node]);
  for (const s of program.body) {
    if (s.type === 'ExportDefaultDeclaration') {
      undoOfExport(s.declaration, undo, keep);
      continue;
    }
    // An exported declaration is read: the module exports it, so it is live.
    if (s.type === 'ExportNamedDeclaration') continue;
    // A binding's own name is a declaration, not a use: `keep` holds it for the mention check.
    if (s.type === 'FunctionDeclaration' && s.id) {
      bind(s.id.name, s);
      keep.add(s.id);
    } else if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations) {
        if (d.id.type === 'Identifier' && isFunction(d.init)) {
          bind(d.id.name, d);
          keep.add(d.id);
        }
      }
    }
    if (
      s.type === 'ExpressionStatement' &&
      s.expression.type === 'AssignmentExpression' &&
      s.expression.operator === '='
    ) {
      const { left, right } = s.expression;
      if (isExportsDown(left) && isUndoValue(right)) {
        undo.add(right);
        keep.add(left.property);
      } else if (isModuleExports(left)) {
        undoOfExport(right, undo, keep);
      }
    }
  }
  if (undo.size === 0 || spellsDown(program, undo, keep)) return new Set();
  const bodies = new Set([...bindings.values()].flat());
  const live = new Set([...undo, ...bodies]);
  const liveRefs = new Set();
  liveNames(program, live, liveRefs);
  const liveReached = reached(liveRefs, bindings, live);
  const undoRefs = new Set();
  for (const u of undo) liveNames(u, new Set(), undoRefs, true);
  const undoReached = reached(undoRefs, bindings, live);
  const dead = new Set(undo);
  for (const n of undoReached) if (!liveReached.has(n)) dead.add(n);
  return dead;
}

function scan(program, source) {
  const consts = constInits(program);
  const aliases = helperAliases(program);
  const found = {
    irreversible: new Set(),
    destructive: new Set(),
    contracting: new Set(),
    constraint: new Set(),
    schemaChange: new Set(),
  };
  const record = (name) => {
    for (const { cls, rule } of NAME_TABLE.get(name) ?? []) found[cls].add(rule);
  };
  const bareDel = new Set();
  let foreign = false;
  let destructiveCall = false;
  let emptyDown = false;
  const dead = deadRoots(program);
  // Removal calls read only from the undo (issue 6150): the grammar does not refuse them.
  const undoRemovals = new Set();
  // The names an ES import binds: the imported and local identifiers of each specifier. An
  // imported name counts only where the module uses it (a call, a value, an alias), so the
  // import itself is not a hit. Its uses are read like any other identifier.
  const importNames = new Set();
  for (const s of program.body) {
    if (s.type !== 'ImportDeclaration') continue;
    for (const sp of s.specifiers) {
      importNames.add(sp.local);
      if (sp.type === 'ImportSpecifier' && sp.imported.type === 'Identifier') {
        importNames.add(sp.imported);
      }
    }
  }
  // The local and imported names of named imports from a call-site module. A live use of one
  // whose name has no verdict in NAME_TABLE is unknown: the file is held by that name.
  const callSiteNames = new Set();
  for (const s of program.body) {
    if (s.type !== 'ImportDeclaration' || !Object.hasOwn(CALL_SITE_MODULES, s.source.value))
      continue;
    for (const sp of s.specifiers) {
      callSiteNames.add(sp.local.name);
      if (sp.type === 'ImportSpecifier' && sp.imported.type === 'Identifier') {
        callSiteNames.add(sp.imported.name);
      }
    }
  }
  let unknownUse = null;
  const noteNoop = (n) => {
    const fn = downFunction(n);
    if (isFunction(fn) && !fn.generator && fn.body.type === 'BlockStatement') {
      if (fn.body.body.every((s) => s.type === 'EmptyStatement' || isLogCall(s))) emptyDown = true;
    }
  };

  walk(
    program,
    (n, inDead) => {
      // Dead code (the undo) is read for the foreign-name refusal and the no-op rollback only.
      if (inDead) {
        if (n.type === 'Identifier' && /[^\x00-\x7f]|\\/.test(source.slice(n.start, n.end))) {
          foreign = true;
        }
        if (isUndoRemoval(n)) undoRemovals.add(n);
        noteNoop(n);
        return;
      }
      switch (n.type) {
        case 'Identifier':
          // A non-ASCII or escaped identifier is not read: the file routes to refusal.
          if (/[^\x00-\x7f]|\\/.test(source.slice(n.start, n.end))) foreign = true;
          // An import binding is not a use. A use of an alias counts as the name it imports.
          if (importNames.has(n)) break;
          if (callSiteNames.has(n.name)) {
            const resolved = aliases.get(n.name) ?? n.name;
            if (!NAME_TABLE.has(resolved)) unknownUse ??= resolved;
          }
          record(n.name);
          if (aliases.has(n.name)) record(aliases.get(n.name));
          if (n.name.toLowerCase() === 'truncate') found.destructive.add('raw-truncate');
          if (n.name === 'del') {
            if (bareDel.has(n)) found.contracting.add('data-delete');
            else found.destructive.add('del-with-argument');
          }
          break;
        case 'UnaryExpression':
          if (n.operator === 'delete') {
            record('delete');
            if (n.argument.type === 'ParenthesizedExpression') destructiveCall = true;
          }
          break;
        case 'FunctionDeclaration':
        case 'FunctionExpression':
          if (destructiveName(n.id)) destructiveCall = true;
          break;
        case 'Literal':
          if (typeof n.value === 'string') {
            for (const r of SQL_RULES) if (r.pattern.test(n.value)) found.destructive.add(r.name);
          }
          break;
        case 'TemplateElement': {
          const text = n.value.cooked ?? n.value.raw;
          for (const r of SQL_RULES) if (r.pattern.test(text)) found.destructive.add(r.name);
          break;
        }
        case 'Property': {
          const k = n.key;
          if (n.method && !n.computed && destructiveName(k)) destructiveCall = true;
          const named = isNamed(k, FLAG_KEY) || (isString(k) && k.value === FLAG_KEY);
          if (named && n.value.type === 'Literal' && n.value.value === true) {
            found.irreversible.add('flag');
          }
          break;
        }
        case 'CallExpression':
        case 'NewExpression': {
          const c = n.callee;
          const prop = c.type === 'MemberExpression' && !c.computed ? c.property : c;
          if (destructiveName(prop)) destructiveCall = true;
          const exported =
            prop.type === 'Identifier' ? (aliases.get(prop.name) ?? prop.name) : null;
          if (
            n.type === 'CallExpression' &&
            exported === ADD_COLUMN &&
            addsRequiredColumn(n, consts)
          ) {
            found.schemaChange.add('add-required-column');
          }
          if (
            c.type === 'MemberExpression' &&
            !c.computed &&
            !c.optional &&
            !n.optional &&
            isNamed(c.property, 'del') &&
            n.arguments.length === 0
          ) {
            bareDel.add(c.property);
          }
          // A helper name spelled as the argument of `require` is a module, not data.
          if (
            n.type === 'CallExpression' &&
            !n.optional &&
            isNamed(prop, 'require') &&
            n.arguments.length === 1 &&
            isString(n.arguments[0])
          ) {
            record(n.arguments[0].value);
          }
          break;
        }
        default:
          break;
      }
      noteNoop(n);
    },
    dead
  );
  return { found, foreign, noopRollback: destructiveCall && emptyDown, unknownUse, undoRemovals };
}

// A call that removes data by name: `.del()`, or a `drop…`/`delete…` method (a knex
// schema drop, or a delete). Only read from the undo, where it does not hold a release.
function isUndoRemoval(n) {
  if (n.type !== 'CallExpression' || n.optional) return false;
  const c = n.callee;
  if (c.type !== 'MemberExpression' || c.computed || c.optional) return false;
  if (c.property.type !== 'Identifier') return false;
  const name = c.property.name;
  return name === 'del' || /^(?:drop|delete)\w*$/.test(name);
}

// Wrapper parameters of a CommonJS module, so the source compiles as Node would
// load it. Compiling runs nothing.
const MODULE_PARAMS = ['exports', 'require', 'module', '__filename', '__dirname'];

function compiles(source) {
  try {
    compileFunction(source, MODULE_PARAMS);
    return true;
  } catch {
    return false;
  }
}

// Classifies one migration source and never executes it. Returns the rule names
// hit per class, and the reasons the fast-path grammar refused it.
export function classifySource(source, kind = 'js') {
  const out = {
    irreversible: [],
    destructive: [],
    contracting: [],
    constraint: [],
    schemaChange: [],
    unclassified: [],
  };
  let text = String(source);
  if (text.length > MAX_SOURCE) {
    out.unclassified.push('too-large');
    return out;
  }
  // A .ts file is read as the text Node's stripper leaves: the same length, so every
  // offset the rules read is the file's own. Its module form is parsed as a module
  // and has no CommonJS compile check (the grammar accepts only its import/export forms).
  if (kind === 'ts') {
    try {
      text = stripTypes(text);
    } catch (err) {
      out.unclassified.push(err.code === UNSUPPORTED ? 'ts-unsupported' : 'syntax');
      return out;
    }
  }
  const isTs = kind === 'ts';
  let program;
  try {
    program = isTs ? parseModule(text, { module: true }) : parseModule(text);
  } catch (err) {
    if (err instanceof RangeError) out.unclassified.push('nesting');
    else if (err instanceof SyntaxError)
      out.unclassified.push(!isTs && compiles(text) ? 'unparsable' : 'syntax');
    else throw err;
    return out;
  }
  // An empty or comment-only file proves nothing, so it is not fast-path.
  if (program.body.length === 0) {
    out.unclassified.push('empty');
    return out;
  }

  let result;
  try {
    result = scan(program, text);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    out.unclassified.push('nesting');
    return out;
  }
  if (result.foreign) {
    out.unclassified.push('non-ascii-identifier');
    return out;
  }
  for (const cls of ['irreversible', 'destructive', 'contracting', 'constraint', 'schemaChange']) {
    out[cls].push(...result.found[cls]);
  }
  if (result.noopRollback) out.destructive.push('noop-rollback');

  if (!isTs && !compiles(text)) {
    out.unclassified.push('syntax');
    return out;
  }
  const refused = checkGrammar(program, result.undoRemovals) ?? result.unknownUse;
  if (refused !== null) out.unclassified.push(refused);
  return out;
}

function collect(out, cls, path, names) {
  for (const rule of names) out[cls].push({ path, rule });
}

// Input: from, to, migrations ({ folder, path, source }[]) and optionally folders,
// every version folder of the tree. With folders, a range with no folder in it
// is refused, as an empty answer would read as fast-path.
export function classifyRange({ from, to, migrations, folders }) {
  const f = parseRelease(from);
  const t = parseRelease(to);
  if (compareLines([t.major, t.minor], [f.major, f.minor]) < 0) {
    throw new Error(`target ${to} precedes ${from}`);
  }
  if (folders !== undefined) {
    if (!folders.some((name) => inRange(parseFolder(name), f, t))) {
      throw new Error(`no migration folder lies in the range ${from} to ${to}`);
    }
  }
  const majorBump = t.major > f.major;
  const out = {
    irreversible: [],
    destructive: [],
    contracting: [],
    constraint: [],
    schemaChange: [],
    unclassified: [],
  };
  let filesInRange = 0;

  for (const m of migrations) {
    const line = parseFolder(m.folder);
    if (!inRange(line, f, t)) continue;
    filesInRange += 1;
    const file = classifySource(m.source, m.kind ?? 'js');
    collect(out, 'irreversible', m.path, file.irreversible);
    collect(out, 'destructive', m.path, file.destructive);
    collect(out, 'contracting', m.path, file.contracting);
    collect(out, 'constraint', m.path, file.constraint);
    collect(out, 'schemaChange', m.path, file.schemaChange);
    collect(
      out,
      'unclassified',
      m.path,
      file.unclassified.map((n) => `unclassified:${n}`)
    );
  }

  const consent =
    majorBump ||
    out.irreversible.length > 0 ||
    out.destructive.length > 0 ||
    out.unclassified.length > 0 ||
    (out.contracting.length > 0 && CONTRACTING_ROUTE === 'consent') ||
    (out.constraint.length > 0 && CONSTRAINT_ROUTE === 'consent');

  return { route: consent ? 'consent' : 'fast-path', majorBump, filesInRange, ...out };
}
