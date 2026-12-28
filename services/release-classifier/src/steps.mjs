// Per-release-step reversibility, as data a gate can read. A step is one release to
// the next; only migrations new in the target release are classified. Rules and the
// meaning of each class: ../README.md (Release steps).

import { classifySource, parseRelease } from './classify.mjs';
import { sameMeaning } from './typescript.mjs';

export const SCHEMA = 'release-reversibility/v1';

// reversible: the previous image still runs on the migrated database.
// forward-only: it may not; the way back is a restore of the pre-upgrade backup.
// unclassified: no forward-only evidence, but a new migration could not be read or a
// known one vanished, so reversible is not established.
export const CLASS = Object.freeze({
  REVERSIBLE: 'reversible',
  FORWARD_ONLY: 'forward-only',
  UNCLASSIFIED: 'unclassified',
});

// Classes of classifySource whose hits make a step forward-only.
const FORWARD_ONLY_CLASSES = Object.freeze([
  'irreversible',
  'destructive',
  'contracting',
  'constraint',
  'schemaChange',
]);

const compare = (a, b) => a.major - b.major || a.minor - b.minor || a.patch - b.patch;
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// A migration is identified by its path without its extension: Ghost moved its
// migrations from .js to .ts (between v6.78.0 and v6.85.0), and the same migration
// keeps its folder and name. The kind is `m.kind` ('js' or 'ts'; 'js' when absent).
const kindOf = (m) => m.kind ?? 'js';
const keyOf = (m) => m.path.replace(/\.(js|ts)$/, '');

// A tree may hold one file per migration. Two files with the same key (x.js and x.ts)
// are not read as one of them: the tree is an error, never a verdict.
function byKey(tree) {
  const map = new Map();
  for (const m of tree) {
    if (map.has(keyOf(m))) throw new Error(`two files for one migration: ${m.path}`);
    map.set(keyOf(m), m);
  }
  return map;
}

// Migrations of `next` that `previous` does not hold. Same kind: the same source, or it
// is new (an edited migration is read again; reading it can only refuse more). Kind
// changed (.js in one release, .ts in the next): not new when the two trees are equal
// once types and positions are removed; otherwise new.
export function newMigrations(previous, next) {
  const before = byKey(previous);
  byKey(next);
  return next.filter((m) => {
    const prev = before.get(keyOf(m));
    if (prev === undefined) return true;
    if (kindOf(prev) === kindOf(m)) return prev.source !== m.source;
    return !sameMeaning({ ...prev, kind: kindOf(prev) }, { ...m, kind: kindOf(m) });
  });
}

function removedMigrations(previous, next) {
  const after = new Set(next.map(keyOf));
  return previous.filter((m) => !after.has(keyOf(m)));
}

// Input: from, to (plain release tags, to after from), previous and next ({ folder,
// path, source }[] of the two releases' migration trees).
export function classifyStep({ from, to, previous, next }) {
  const f = parseRelease(from);
  const t = parseRelease(to);
  if (compare(t, f) <= 0) throw new Error(`target ${to} does not follow ${from}`);
  // Two trees with no migration in either leave nothing read: a reversible answer with
  // 0 new files would be no evidence at all, so the step is refused as an error.
  if (previous.length === 0 && next.length === 0) {
    throw new Error(`no migration in either tree, ${from} or ${to}: nothing is read`);
  }
  const majorBump = t.major > f.major;
  const fresh = newMigrations(previous, next);
  const forwardOnly = [];
  const unclassified = [];
  if (majorBump) forwardOnly.push({ path: '', class: 'major', rule: 'major-bump' });
  for (const m of fresh) {
    const file = classifySource(m.source, kindOf(m));
    for (const cls of FORWARD_ONLY_CLASSES) {
      for (const rule of file[cls]) forwardOnly.push({ path: m.path, class: cls, rule });
    }
    for (const rule of file.unclassified) {
      unclassified.push({ path: m.path, rule: `unclassified:${rule}` });
    }
  }
  for (const m of removedMigrations(previous, next)) {
    unclassified.push({ path: m.path, rule: 'removed-migration' });
  }
  forwardOnly.sort(byPath);
  unclassified.sort(byPath);
  // Forward-only wins over unclassified: no unread file can make a step less reversible
  // than forward-only, and the unclassified list stays in the record for a gate that
  // refuses on it.
  let cls = CLASS.REVERSIBLE;
  if (unclassified.length > 0) cls = CLASS.UNCLASSIFIED;
  if (forwardOnly.length > 0) cls = CLASS.FORWARD_ONLY;
  return { from, to, class: cls, majorBump, newFiles: fresh.length, forwardOnly, unclassified };
}

const SEVERITY = [CLASS.REVERSIBLE, CLASS.UNCLASSIFIED, CLASS.FORWARD_ONLY];

// Input: releases, ordered oldest first; the first is the pinned release and its
// migrations are the baseline. Each later release is one step from the one before.
export function classifySteps({ releases }) {
  if (!Array.isArray(releases) || releases.length < 2) {
    throw new Error('need at least two releases: the pinned one and one to move to');
  }
  const steps = [];
  for (let i = 1; i < releases.length; i += 1) {
    steps.push(
      classifyStep({
        from: releases[i - 1].tag,
        to: releases[i].tag,
        previous: releases[i - 1].migrations,
        next: releases[i].migrations,
      })
    );
  }
  const worst = Math.max(...steps.map((s) => SEVERITY.indexOf(s.class)));
  const unclassifiedFiles = steps.reduce((n, s) => n + s.unclassified.length, 0);
  return {
    schema: SCHEMA,
    pinned: releases[0].tag,
    class: SEVERITY[worst],
    unclassifiedFiles,
    steps,
  };
}
