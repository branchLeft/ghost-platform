# release-classifier

Static reversibility check for a Ghost upgrade range. It reads the migration
source shipped at the target release tag and decides whether the range may
take the automatic fast path or is refused. A refused range keeps the tenant on
its current version, and the tenant is not asked. Nothing is executed, and no
image is pulled. The route name `consent` in the code is the refused route; it
asks nobody for consent.

Scope: this classifies. It does not open PRs, move tenants, or change state.

## Range

Migrations are read from Ghost's `migrations/versions/<MAJOR.MINOR>/` directory at the
target tag. Its path inside the tree moved between v6.65.0 and v6.78.0
(`ghost/core/core/server/...` before, `ghost/core/server/...` after); `promote/` finds
it, this package takes the directory it is given. A folder is in range when it lies
between the pinned and target minor lines, both inclusive. See Open questions for why
the lower bound is inclusive.

## How a file is read

Each file is parsed once by [acorn](https://github.com/acornjs/acorn), a maintained
JavaScript parser pinned to an exact version in `package.json` and `package-lock.json`.
Acorn builds a syntax tree: comments, strings, template literals, regex literals,
numbers and punctuators are read as the language reads them. Every rule below walks
that tree, never the raw text. So a comment marker inside a string, a quote inside a
regex, or a call inside a template substitution cannot hide code.

The reader fails closed. A file routes to refusal (`consent`), with the reason below, when:

- acorn refuses it (`unclassified:syntax`; `unparsable` when Node's own loader
  accepts a form acorn does not yet know);
- it has no statements at all, an empty file or one that is only comments
  (`unclassified:empty`);
- its nesting is deeper than the walk allows (`unclassified:nesting`);
- it is over one million characters (`unclassified:too-large`).

An identifier with any character outside ASCII, or one written with a unicode escape,
routes to refusal as `unclassified:non-ascii-identifier`. A `.js` file that does not
compile as a CommonJS module routes to refusal as `unclassified:syntax` (`vm.compileFunction`
parses it; nothing runs).

### TypeScript (`.ts`)

From v6.78.0 to v6.85.0 Ghost's migrations went from `.js` to `.ts`. A `.ts` file is
read with its types removed by Node's own stripper, `module.stripTypeScriptTypes` in
strip mode (`src/typescript.mjs`). No package is installed for it. The stripper refuses,
and the file routes to refusal as `unclassified:ts-unsupported`, every form that cannot
be removed without changing meaning: `enum`, `namespace`, parameter properties and
`export =`. A `.ts` that is not TypeScript is `unclassified:syntax`. The stripped text
has the same length, so every offset the rules read is the file's own.

The stripped text is parsed as an ES module. Its forms are the ones the grammar takes
for a `.js` file, plus the forms seen in Ghost's `.ts` migrations:

- a static `import` of a known module (`import x from '…'`, `import * as x from '…'`,
  `import { a } from '…'` where `a` is an allowlisted export), bound as its `require`
  would be;
- `export default <expression>`, the value of the module, as `module.exports =` is.

Everything else is refused as before. Dynamic `import()`, re-exports, `export default`
of a function or class, an import of a module not in `KNOWN_MODULES`, and a top-level
`await` are all refused. A `.ts` file has no CommonJS compile check: its module form
is what the grammar reads.

A `.ts` that differs from its `.js` only in its names, its types and the module forms
above is the same migration. See Release steps.

An import that binds no name (`import 'm'`, `import {} from 'm'`, or `import {type A} from
'm'`, whose only specifier is type-only and is blanked by the stripper, leaving the module
import) runs its module for the effect. It is never equal to anything across a kind change,
so the file is new and read; and in a new file an import of a module outside
`KNOWN_MODULES` is refused. `import type { A } from 'm'` as a whole statement is erased by
the stripper and is ignored.

The check on the tree is the same whatever the reader: the class hits are read from
identifier nodes, the no-op rollback check from the `down` function's body, and the
fast-path grammar from every node it visits, refusing the first node it does not
accept. A string that spells a name is a string node, so it is data.

## Routes

A file is fast-path only if no class below matches it. The route is `consent` (refused)
when any class matches anywhere in the range, and `fast-path` otherwise.

A name in classes 2 to 5 is a hit wherever it occurs as an identifier token: called,
passed by reference (`keys.map(removeSetting)`), aliased, destructured, optionally
chained (`removeSetting?.(`) or used as a property name. A string that spells one is
data, not a hit, except as the argument of `require`.

1. **Major bump.** The target major is above the pinned major. Always refused.
2. **Irreversible** (always refused). Ghost's own flag, or a helper that sets it:
   - `flag`: the key `irreversible`, bare or quoted, set to `true`. Ghost's runner
     refuses a rollback on any truthy value, so the grammar accepts this key only
     with the literal `false` as its whole value. Any other value (`1`, `!0`,
     `(true)`, a constant, a shorthand `{ irreversible }`) is refused as
     `unclassified:irreversible`.
   - `helper`: `createIrreversibleMigration`.
   - `wrapper`: `dropTables`. It sets the flag, so dropping a table is irreversible.
3. **Destructive** (always refused). Data or structure removed with no way back from
   the migration: `deleteTable`, `recreateTable`, `dropDevelopmentCopy`,
   `removeSetting`, raw `DROP TABLE` or `DELETE FROM` spelled in a string or
   template (escapes are decoded first), `truncate`, `delete`, and `del` other than
   a `.del()` with no argument. Also `noop-rollback`: a `down()` that does nothing, or
   only logs, in a file that also calls something destructive-looking.
   **Undo step**: a removal is not read only when it sits in a positively identified undo:
   the `down` argument after an `up` argument of the builder call, a `down` property of the
   exported object, or `exports.down =` with a plain function or name. A top-level
   non-exported function is skipped only when the undo names it and no other code does.
   If `down` is spelled anywhere else (`this.down()`, `exports.up = exports.down`, a
   chained assignment, an exported `down`), nothing is skipped. The grammar and
   `noop-rollback` are unchanged.
4. **Contracting** (routed by `CONTRACTING_ROUTE`, pinned to the refused route `consent`). Lossy:
   `dropColumn`, `dropColumns`, `createDropColumnMigration`, `.del()` with no argument,
   and permission removal (`removePermission`, `removePermissionFromRole`,
   `createRemovePermissionMigration`). A rollback re-adds a dropped column empty,
   and a delete loses rows. `removePermission`'s rollback re-adds only the configured
   permission. Its `up` deleted every permission row with the same action and object
   type, and those sibling rows are not restored.
5. **Constraint** (routed by `CONSTRAINT_ROUTE`, pinned to the refused route `consent`). Schema-only
   constraint drops: `dropIndex`, `dropUnique`, `dropForeign`. Kept apart from data loss.
6. **Unclassified** (always refused). The fast-path grammar below refused the file.
   The reason is `unclassified:<name>`, the first node or token the grammar did not
   accept. Only the first is reported; the classes above are all reported.

## Fast-path grammar

A file is fast-path only if it is made entirely of these forms, checked by
`src/grammar.mjs`. Anything else is refused.

- Statements: `const` and `let` declarations that initialise a name once;
  `module.exports = <expression>`; `return`; expression statements; function
  declarations.
- Expressions: literals (a template literal with no substitution), array and object
  literals, spread, function and arrow expressions, `await` in an async function,
  unary `-`, `+`, `!`, and the arithmetic, comparison and logical binary operators.
- Names: a name bound by `require('<known module>')`, or destructured from one with
  keys on the allowlist; a local declared once; a parameter. Every name must be
  declared before it is used, and no name is declared twice in nested scopes.
- Calls, and only these:
  - a bare name bound from a known module, or a property of such a module, whose
    name is in `MODULE_EXPORTS`;
  - `knex(` or `connection(` where that name is a parameter of a migration function,
    meaning a function passed directly to `createTransactionalMigration` or
    `createNonTransactionalMigration`, named `up` or `down`, or held under such a key;
  - a method whose name is in `METHODS` (`where`, `whereNull`, `map`, `toString`) on
    a value that is not a module.
- Refused, whatever the name: the key `irreversible` with any value but the
  literal `false`; any assignment other than the declaration and
  `module.exports` forms (`=`, `+=`, `&&=`, `||=`, `??=`, destructuring assignment,
  `++`), every control-flow word, `?.`, computed access, tagged templates, `new`,
  `class`, getters and methods in object literals, generators, regex literals, a
  property that is not allowlisted, and a call whose callee is a local name or a
  parameter. A local helper is therefore fast-path when handed to `map` or a wrapper
  by reference, and refused when called by name.

Member calls and bare calls are told apart by the tree (a `MemberExpression` callee
or an `Identifier` callee), never by name. `KNOWN_CALLS` holds each allowed name with its reason; the
lists `MODULE_EXPORTS`, `METHODS` and `HANDLES` in `src/allowlist.mjs` say in which
form a name may be called, and a test pins that each is a `KNOWN_CALLS` key.
`KNOWN_MODULES` lists the modules a file may require. `update` and `raw` are
deliberately not on the allowlist.

## Rollback residuals (owner ruled: option A)

The owner ruled option A on the decision card: files that use the helpers below stay
fast-path, with the residual recorded here. The allowlist is a judgement. Four
entries, and one more, give a rollback that runs even when the `up` step was skipped,
so it can delete an object that existed before the migration. The entries say so.
The residual is:

> A fast-path migration's rollback is safe only if its up step created the object
> (it ran once). A re-run after a skipped up deletes what existed.

- `addTable`: the rollback drops the table whether or not `up` created it. The
  `replaceDevelopmentCopy` option is for development and test only, and the classifier
  cannot see it.
- `addSetting`: the rollback deletes the setting by key, whether or not `up` inserted it.
- `addPermissionToRole`: the rollback deletes the permission-role link, whether or not
  `up` created it.
- `addPermissionWithRoles`: the rollback deletes every permission row with the same
  action and object, not only this one. It runs even if `up` was skipped.
- `createAddColumnMigration`: the rollback drops the column whenever it exists. Rows
  written to it since the upgrade are lost, and so is any pre-existing column data when
  `up` was skipped.

Consequence: the classifier routes a range to fast-path on these files. Basis: the
migration runner executes each migration once per database, so the skipped-up case
should not occur in a normal upgrade. That is an assumption, not verified in this run.

Pinned routes are the owner's rulings. Changing a constant is a ruling, not a
refactor. The test suite pins the current values.

## Premise correction

The issue body says no 6.x migration uses the irreversible helper yet. That is
wrong. `6.0/2025-06-30-13-59-10-remove-mail-events-table.js` calls `dropTables`,
so it is irreversible through the wrapper.

With the inclusive range, that migration is in range for any upgrade whose pinned
minor is 6.0. So `v6.0.0` to `v6.1.0` routes to refusal on it. Ranges that start at 6.1
or later do not include it.

## Usage

    node src/cli.mjs --from v6.55.0 --to v6.69.0 --versions <path>/migrations/versions

Exit 0 is fast-path. Exit 2 is the refused verdict (route `consent`). Exit 1 is an error (bad arguments,
an unreadable or unexpected tree, a range with no version folder in it): nothing is
classified, and the message goes to stderr, not a verdict. A caller must treat any
non-zero exit as not fast-path. The JSON output lists every matched file with its
rule, per class.

The reader takes the tree as Ghost's runner loads it: every entry whose name does not
start with a dot is a migration, whatever its extension, and a directory is loaded
through its index file. So an entry in a version folder that is not a regular `.js` or
`.ts` file (`.cjs`, `.mts`, `.JS`, no extension, a directory, a symbolic link) is an error,
exit 1, as is a stray entry beside the version folders. The one exception is Ghost's
`next` folder, which holds the next release's migrations while they are in development:
it is skipped while it holds nothing but dot-entries (at v6.85.0, a `.gitkeep`), and
refused, as a stray entry, once it holds anything else. Whether Ghost's runner loads
an empty `next` is not verified here; that is the reason it is named as a residual. A versions directory with no
version folder, and a range with no version folder in it, are errors too. An empty
answer would otherwise read as fast-path.

A version folder in range that holds no migration is still a folder in range. It
reads as zero migrations, so a range whose only folders in range are empty is the
fast path, with `filesInRange` 0. Git cannot carry an empty folder, so a checkout
never has one.

## Release steps

The range classifier above asks whether a migration's own rollback runs. The step
classifier asks the question the restore policy needs: after this release has migrated
the database, does the previous image still run on it? If not, the only way back is a
restore of the pre-upgrade backup, and the step is forward-only.

    node src/steps-cli.mjs --release v6.57.0=<dir> --release v6.58.0=<dir> --release v6.59.0=<dir>

Each `<dir>` is Ghost's `migrations/versions` directory at that tag, oldest first. The
first release is the pinned one; every later release is one step from the one before.
Only migrations new in the step's target are read. A migration is identified by its path
without its extension. Within one kind (`.js` and `.js`, or `.ts` and `.ts`), a file is
new when its source differs, so an edited migration is read again. Across a kind change
(a `.js` in the previous tree, a `.ts` in the target), it is new only when the two trees
are not equal: both are parsed, the `.ts` with its types removed, and then compared with
positions, raw text and source type dropped; the `module.exports = X` and `export default X`
forms are one node, and `const { a } = require(M)`, `import { a } from M`,
`require(M).default` and `import X from M` are one binding each. Anything else must be
the same tree. Two files for one migration (`x.js` and `x.ts` in one tree) are an error.
So a patch release that adds no migration is a reversible step, and an edited migration
is read again.

Per step the output carries `class`, `majorBump`, `newFiles`, `forwardOnly` (each hit with
its path, class and rule) and `unclassified` (new files the grammar refused, and
`removed-migration` for a path that was in the previous tree and is gone). The record
carries `schema` (`release-reversibility/v1`), `pinned`, the worst `class` over all
steps and `unclassified` files in total.

- `forward-only`: any new file hits a class of the range classifier (irreversible,
  destructive, contracting or constraint), changes a column in place (`rename-column`
  for `createRenameColumnMigration`, `set-nullable` for `createSetNullableMigration`),
  adds a column that is not nullable and has no default (`add-required-column`, read when
  the definition is an object literal), or the step is a major bump. The name-based rules are the same as above; every hit
  is listed, so a gate can read why.
- `unclassified`: no forward-only hit, but a new file was refused or a known one is gone.
  Reversible is not established.
- `reversible`: new files were read, none hit a rule, none was refused.

Forward-only wins over unclassified in `class`: an unread file cannot make a step less
reversible than forward-only. The `unclassified` list stays in the record, so a gate that
refuses on unreadable files reads it there. The worst class over the steps orders
reversible, then unclassified, then forward-only.

Exit 0 is every step reversible. Exit 2 is any other class. Exit 1 is an error (usage,
an unreadable tree, tags out of order, fewer than two releases, two trees with no migration, the same directory
passed for two tags): nothing is classified.
A caller must treat any non-zero exit as not reversible.

What a step class does not say: a new column that is required and has no default breaks
the previous image. `add-required-column` reads the call to `createAddColumnMigration`,
however the helper is named in this file: a renamed import (`import { createAddColumnMigration
as add }`), a renamed require pattern, or a `const add = createAddColumnMigration` alias.
The definition, the third argument, is resolved through parentheses, type assertions
(`as`, `satisfies`, `!`) and a `const` of this same file. After that resolution anything
that is not a plain object literal is a hit: the reader does not pass what it cannot
read. A spread, or a `nullable` that is not literally `true`, with no `defaultTo`, is a
hit too. The fourth argument (the options object) is not read. A definition passed in
from another file or a helper is not resolved, so it is a hit. A column whose type
changed is not read here, and the live check is its cover.

Equal content in two different directories is not refused: a step between two tags whose
trees hold the same migrations (a patch, or a minor bump that adds nothing) is read as it is,
with 0 new files. Only the same directory passed for two tags is refused by the steps CLI.
The range route above is unchanged by `rename-column` and `set-nullable`: those two are
reported under `schemaChange` and do not move `route`.

## Release gate

The gate reads the record the step classifier printed and the upgrade about to be
applied, and answers accepted or refused. It has no approving route and no consent
route: a record that is not plainly reversible is refused.

The gate reads each step's own tags: a step must move forward, its `majorBump` must agree
with its tags (a record may not call a major bump minor), and tags are plain `v?MAJOR.MINOR.PATCH`
read as written, with no padding. An impossible record is `record-unreadable`. A tag given
as `6.65.0` against a record of `v6.65.0` is refused as `release-mismatch`: that is safe,
and a CI caller passes the tag exactly as the record holds it. The gate never throws: a
record that cannot be read, including a getter that throws, is a refusal.

    node src/steps-cli.mjs --release v6.65.0=<dir> --release v6.66.0=<dir> > record.json
    node src/gate-cli.mjs --record record.json --pinned v6.65.0 --target v6.66.0

`assertReleaseReversible(record, { pinned, target })` in `src/gate.mjs` is the same check
as a pure function, for a caller that holds the record in memory. It accepts only when
all of these hold, and otherwise returns `{ ok: false, reason, detail }` with one reason:

- `record-unreadable`: not an object, not schema `release-reversibility/v1`, an unknown
  class, a missing or malformed list, a bad file count.
- `release-mismatch`: the record's pinned release, or the release it ends at, is not the
  one being applied, or the release given has no plain pinned and target tags.
- `chain-broken`: no steps, or a step that does not start where the one before ended.
- `forward-only`: any step lists a forward-only hit or a major bump, or the record or a
  step says forward-only. This covers contracting and destructive migrations.
- `unclassified`: any step lists an unread file, or the record or a step says
  unclassified, or the unread file count is above zero.

The record's own `class` is never trusted alone. Each step's lists are read, and both must
agree on reversible. A record whose top-level class says reversible while a step lists a
hit is refused.

Exit 0 is accepted. Exit 2 is a refusal, including a record file that cannot be read or
parsed. Exit 1 is a usage error and is never an acceptance: a caller treats any non-zero
exit as refused.

Not here: signing the verdict as an attestation on the image digest, and running this
where the upgrade is applied. This is the check those steps call.

## Tests

    pnpm test

Run on the Node version in `.nvmrc`. The fixtures under `test/fixtures/versions/` and
`test/fixtures/fast-path/` are copies of upstream Ghost source (see Licence).
Full-line comments were removed from the copies so they pass the repo's
comment-block gate. The code is otherwise unchanged, apart from the formatter's
trailing-comma change. The `fast-path` copies are the 22 files of the real range that
the previous design routed fast-path; the test pins which stay fast-path under the
grammar and which do not, and why. Synthetic sources cover the rules and evasions no
real fixture exercises. The raw SQL in the tests is assembled from parts, so no SQL
literal sits in the source.

The step tests build release trees from further real copies under `test/fixtures/steps/`
and `test/fixtures/rename-at-v6.58.0/` (the rename migration as shipped in v6.58.0, before
its algorithm option was edited). The folders 6.56 to 6.59, 6.65 and 6.66 were read from
the upstream tags: each folder used in a comparison is complete there. Older folders are
not in the trees; they are the same in both releases of each step.

The control case: an irreversible migration in a non-newest folder of the range
routes to refusal. A mutant that checks only the target folder for irreversible rules
fails that test.

## Licence

The fixtures are copies of Ghost source, MIT-licensed by Ghost Foundation. The licence
text is in `test/fixtures/LICENSE-ghost`, copied verbatim from the upstream `LICENSE`
at v6.69.0.

## Open questions

- **Lower bound.** An exclusive bound would fail open. A tenant on v6.57.0 that upgrades
  to v6.57.1 after that patch adds a destructive migration to folder 6.57 would see an
  empty range. So the bound stays inclusive. The cost is measured: the upstream
  `versions` tree is identical at v6.57.0 and v6.57.1, and the classifier still routes
  `v6.57.0` to `v6.57.1` refused on the two 6.57 files (the leaf-rows and
  reset-automation migrations). A possible fix is to compare the pinned and target
  trees and classify only files that are new since the pinned tag. The range route does
  not do that; the per-step classifier (Release steps) does.
- **Contracting, constraint and unclassified.** Their routes are pinned constants,
  and the unclassified allowlist needs a ruling on each addition.
- **Rollback residuals.** Ruled: option A. The files stay fast-path with the residual
  recorded above. The assumption it rests on is not verified.
- **A range with no version folder in it.** Ghost has no folder for a minor line with
  no migrations (the v6.69.0 tree has no `6.62`), so `v6.62.0` to `v6.62.1` reads no
  folder and exits 1. Exit 1 is an error, not the refused verdict (exit 2), and it is
  not fast-path. Telling that apart from a
  partial or wrong tree needs the list of minor lines Ghost shipped, a second input
  that is not built here.
- **Local helpers called by name.** A file that declares `const add = (n) => ...` and
  calls `add('x')` routes to refusal, although the helper's body is checked. Allowing it
  needs a rule that a local bound once to a function is callable. It is not built:
  the default is refusal.

## Not claimed

This does not establish that a range is safe. It checks migration source against
a fixed grammar and a fixed list of names, and forms outside them route to refusal as
unclassified. Helpers on the allowlist are trusted on the basis of the reasons beside
them, so a data change written in a form the allowlist accepts, but whose effect the
reason does not cover, passes unseen.
