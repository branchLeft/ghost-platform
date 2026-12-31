'use strict';

const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const { tierOf, TIER_ONE, TIER_TWO } = require('./policy');

// A refusal record sits next to the refused bytes. Its presence is what
// makes a digest refused for every feature sharing this quarantine
// directory, for good: positive verdicts never expire, so nothing that
// reads this directory may promote, overwrite or delete bytes it names.
const REFUSED_SUFFIX = '.refused.json';
// Sidecar suffix recording which target paths are waiting on a digest, so a
// restart can tell a still-pending hold apart from a permanently quarantined
// refusal -- both live at `<quarantinePath>/<digest>`, but only a hold has
// one of these next to it.
const HOLDS_SUFFIX = '.holds.json';
// Sidecar suffix for a family's copy ledger: which stored paths one upload
// made (the processed image, its `_o` original, any responsive derivative),
// so a freeze can reach every one of them. See recordCopy().
const COPIES_SUFFIX = '.copies.json';
// A sealed tier-two item number is taken by creating `sealed-item-<n>.claim`
// exclusively. Two processes sharing this directory cannot both create it, so
// a number is never given twice. Empty, never removed, never a digest's bytes.
const CLAIM_PREFIX = 'sealed-item-';
const CLAIM_SUFFIX = '.claim';
const CLAIM_NAME = /^sealed-item-(\d+)\.claim$/;
const MAX_CLAIM_ATTEMPTS = 100;
// Every orphan the sweep removes is logged with this prefix, so a log search
// or alert has one fixed string to match.
const ORPHAN_LOG_PREFIX = 'ScanningStorageAdapter: orphaned quarantine bytes';
// The same for a crash-residue temp file the sweep removes.
const TEMP_LOG_PREFIX = 'ScanningStorageAdapter: crash-residue quarantine temp file';
// A temp file a live writer owns is only ever as old as the write timeout (60
// seconds by default). No sweep removes a temp file younger than this, however
// small the orphan age it was given.
const TEMP_MIN_AGE_FLOOR_MS = 60_000;
// Exactly the name tempNameFor makes: `.<target>.<pid>.<12 hex digits>.tmp`.
const TEMP_NAME_PATTERN = /^\..+\.\d+\.[0-9a-f]{12}\.tmp$/;

function tempNameFor(target) {
  // Leading dot and a trailing .tmp: never a digest, never a sidecar, so no
  // reader of this directory can mistake a half-written file for either.
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  return path.join(path.dirname(target), `.${path.basename(target)}.${suffix}`);
}

// The rename is what makes a reader see either the old file or the whole
// new one, never a prefix. The fsyncs make that still true after a power
// loss: without the file fsync the rename can land before the data, and
// without the directory fsync the rename itself may not survive.
async function writeFileAtomic(target, data) {
  const temp = tempNameFor(target);
  const handle = await fs.open(temp, 'wx');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temp, target);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
  await fsyncDir(path.dirname(target));
}

// Synchronous twin for the sidecar's read-modify-write, which must not
// yield to another registry between its read and its write.
function writeFileAtomicSync(target, data) {
  const temp = tempNameFor(target);
  const fd = fsSync.openSync(temp, 'wx');
  try {
    fsSync.writeFileSync(fd, data);
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
  try {
    fsSync.renameSync(temp, target);
  } catch (err) {
    fsSync.rmSync(temp, { force: true });
    throw err;
  }
  fsyncDirSync(path.dirname(target));
}

async function fsyncDir(dir) {
  let handle;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch {
    // Some filesystems refuse to fsync a directory; the rename has still
    // happened, only its durability across a power loss is weaker.
  } finally {
    if (handle) await handle.close();
  }
}

function fsyncDirSync(dir) {
  let fd;
  try {
    fd = fsSync.openSync(dir, 'r');
    fsSync.fsyncSync(fd);
  } catch {
    // As fsyncDir.
  } finally {
    if (fd !== undefined) fsSync.closeSync(fd);
  }
}

// Refused bytes are named by digest, never by the uploader's filename: a
// filename cannot be chosen to collide with, or overwrite, another tenant's
// quarantined object.
async function quarantineBytes(quarantinePath, digest, buffer) {
  await fs.mkdir(quarantinePath, { recursive: true });
  const target = path.join(quarantinePath, digest);
  await writeFileAtomic(target, buffer);
  return target;
}

// True when the bytes on disk under `digest` are exactly the bytes that
// digest names. A missing file is not a match.
async function quarantinedBytesMatch(quarantinePath, digest, computeDigest) {
  try {
    const buffer = await fs.readFile(path.join(quarantinePath, digest));
    return computeDigest(buffer) === digest;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function refusalPath(quarantinePath, digest) {
  return path.join(quarantinePath, `${digest}${REFUSED_SUFFIX}`);
}

// Fails closed: only a missing record means "not refused". Any other stat
// error throws, so no caller can read it as licence to promote or delete.
function isRefused(quarantinePath, digest) {
  return (
    fsSync.statSync(refusalPath(quarantinePath, digest), { throwIfNoEntry: false }) !== undefined
  );
}

// An older release wrote the sidecar as one file. Splitting it into one entry
// per owner renames the file to a dotfile "aside" copy first, and removes the
// copy only once every entry has landed (see hold.js). While the copy exists
// it is the only record of the hold, so it is a hold on `digest` exactly as a
// sidecar is. The first capture is the digest the copy names.
const SPLIT_ASIDE_NAME = /^\.(.+?)\.holds\.json\.[^.]+\.json$/;

// True when an unfinished split's aside copy names `digest`. Fails closed: a
// listing error other than a missing directory throws, so no caller reads it
// as "no hold".
function hasSplitAside(quarantinePath, digest) {
  let names;
  try {
    names = fsSync.readdirSync(quarantinePath);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  return names.some((name) => {
    const match = SPLIT_ASIDE_NAME.exec(name);
    return match !== null && match[1] === digest;
  });
}

// Fails closed like isRefused: only a missing sidecar means "no hold". Only
// presence is read, so a sidecar nobody can parse still counts as a hold. An
// unfinished split's aside copy counts too: a failed split (a full disk, say)
// leaves the copy with no sidecar, or an empty one, standing, and the bytes
// stay held until a later split completes.
function hasHoldSidecar(quarantinePath, digest) {
  const sidecar = fsSync.statSync(path.join(quarantinePath, `${digest}${HOLDS_SUFFIX}`), {
    throwIfNoEntry: false,
  });
  return sidecar !== undefined || hasSplitAside(quarantinePath, digest);
}

// The tier a parsed record says it was sealed or frozen at; when an older
// release wrote it without one, the tier its verdict derives.
function tierOfRecord(parsed) {
  if (parsed.tier === TIER_ONE || parsed.tier === TIER_TWO) return parsed.tier;
  return tierOf(parsed) ?? TIER_TWO;
}

// Throws when the file cannot be read or is not a JSON object.
function parseRecord(file) {
  const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`refusal record ${path.basename(file)} is not an object`);
  }
  return parsed;
}

// Returns the verdict a refusal was recorded with, or null when the digest
// was never refused. A record that exists but cannot be parsed is still a
// refusal: it reads back as one with no classification, which the refusal
// error words generically. `tier` is what the record says, or what the
// verdict derives when an older release wrote it without one; a record that
// cannot be read is tier two, so nothing ever lifts it.
function readRefusal(quarantinePath, digest) {
  let raw;
  try {
    raw = fsSync.readFileSync(refusalPath(quarantinePath, digest), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...parsed, tier: tierOfRecord(parsed), evidence: digest };
    }
  } catch {
    // fall through
  }
  return { classification: 'csam', tier: TIER_TWO, evidence: digest };
}

// The record a match is sealed with. The tier says what was done: a tier-two
// match is a seal (`sealedAt` is when the reporting clock started), a tier-one
// match a freeze (`frozenAt`). Neither carries anything but the verdict's own
// fields and a time, so the record itself is safe to hand to a reviewer.
function recordFor(verdict, tier, existing, nowIso) {
  const record = {
    classification: verdict && verdict.classification,
    matchType: verdict && verdict.matchType,
    source: verdict && verdict.source,
    tier,
    action: tier === TIER_TWO ? 'seal' : 'freeze',
  };
  if (existing && existing.frozenAt) record.frozenAt = existing.frozenAt;
  if (tier === TIER_TWO) record.sealedAt = (existing && existing.sealedAt) || nowIso;
  else record.frozenAt = nowIso;
  return record;
}

function isItemNumber(value) {
  return Number.isInteger(value) && value >= 1;
}

function claimPath(quarantinePath, item) {
  return path.join(quarantinePath, `${CLAIM_PREFIX}${item}${CLAIM_SUFFIX}`);
}

function isClaimName(name) {
  return name.startsWith(CLAIM_PREFIX) && name.endsWith(CLAIM_SUFFIX);
}

// The highest item number any claim file names; 0 when there is none.
function highestClaimGiven(quarantinePath) {
  let highest = 0;
  for (const name of listEntries(quarantinePath)) {
    const match = CLAIM_NAME.exec(name);
    if (match && Number(match[1]) > highest) highest = Number(match[1]);
  }
  return highest;
}

// The highest item any readable record carries. A file that cannot be read is
// skipped here; listSealedItems counts it.
function highestItemInRecords(quarantinePath) {
  let highest = 0;
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(REFUSED_SUFFIX))) {
    try {
      const { item } = parseRecord(path.join(quarantinePath, name));
      if (isItemNumber(item) && item > highest) highest = item;
    } catch {
      // Skipped, and counted by listSealedItems.
    }
  }
  return highest;
}

// Takes the next item number by creating its claim file exclusively. Starts
// one above the highest claim or record number, and on EEXIST (another
// process took that number first) tries the next. Any other error is thrown.
function claimNextItem(quarantinePath) {
  const start =
    Math.max(highestClaimGiven(quarantinePath), highestItemInRecords(quarantinePath)) + 1;
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    const item = start + attempt;
    try {
      fsSync.writeFileSync(claimPath(quarantinePath, item), '', { flag: 'wx' });
      return item;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`no free sealed item number after ${MAX_CLAIM_ATTEMPTS} attempts`);
}

// The item a tier-two seal carries: the one given, when it is a positive whole
// number, else a newly claimed one. Numbering never stops a seal: when a number
// cannot be taken, the record carries none, and listSealedItems numbers it later.
function itemForSeal(quarantinePath, given) {
  if (isItemNumber(given)) return given;
  try {
    return claimNextItem(quarantinePath);
  } catch {
    return undefined;
  }
}

// Record first, bytes second: see the README's "Sealing order", which also
// covers releaseBytes. `onRecordWritten` is a test seam between the steps.
// A refused digest is never downgraded: a tier-one freeze is replaced by a
// tier-two seal when a later verdict says exact, and a seal is never
// replaced by anything. `now` is a test seam for the clock the seal starts.
// `item`, when a positive whole number, is the item a tier-two seal carries
// (one match's files share it); otherwise a number is claimed. `tierOverride`,
// when given, is the tier the record is sealed at instead of the verdict's own:
// a copy withheld by a family's freeze keeps the tier of that family's match.
async function sealRefusal(
  quarantinePath,
  digest,
  buffer,
  verdict,
  computeDigest,
  { onRecordWritten, now, item, tierOverride } = {}
) {
  await recordRefusal(quarantinePath, digest, verdict, { now, item, tierOverride });
  if (onRecordWritten) await onRecordWritten();
  if (await quarantinedBytesMatch(quarantinePath, digest, computeDigest)) return;
  for (const aside of asideCopiesOf(quarantinePath, digest)) {
    restoreAside(aside, path.join(quarantinePath, digest));
    if (await quarantinedBytesMatch(quarantinePath, digest, computeDigest)) return;
  }
  await quarantineBytes(quarantinePath, digest, buffer);
}

// The record alone. On its own only for a matched picture whose bytes are
// gone, because its path was written again before the verdict arrived.
async function recordRefusal(
  quarantinePath,
  digest,
  verdict,
  { now = () => new Date().toISOString(), item, tierOverride } = {}
) {
  // A refused digest that no policy tier names (a caller passing a bare
  // verdict) is a freeze, the reversible one.
  const tier = tierOverride ?? tierOf(verdict) ?? TIER_ONE;
  const existing = isRefused(quarantinePath, digest) ? readRefusal(quarantinePath, digest) : null;
  if (!existing || (existing.tier === TIER_ONE && tier === TIER_TWO)) {
    await fs.mkdir(quarantinePath, { recursive: true });
    const record = recordFor(verdict, tier, existing, now());
    if (tier === TIER_TWO) {
      const number = itemForSeal(quarantinePath, item);
      if (number !== undefined) record.item = number;
    }
    await writeFileAtomic(refusalPath(quarantinePath, digest), JSON.stringify(record));
  }
}

const RELEASING_INFIX = '.releasing.';

// Only called once the record is in place, so the directory exists.
function asideCopiesOf(quarantinePath, digest) {
  const prefix = `${digest}${RELEASING_INFIX}`;
  return fsSync
    .readdirSync(quarantinePath)
    .filter((n) => n.startsWith(prefix))
    .map((n) => path.join(quarantinePath, n));
}

// Someone else (a sealer, the sweep, another releaser) may already have
// moved it back.
function restoreAside(aside, target) {
  try {
    fsSync.renameSync(aside, target);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// Removes unrefused bytes, safely against a sealer in another process:
// move them aside under a unique name, THEN check for a refusal record, and
// put them back if there is one. Only the aside name is ever unlinked.
// `keepIfHeld` makes a hold sidecar count like a record, for the orphan
// sweep, which must never remove bytes a hold is waiting on. Returns true
// when the bytes were removed. `onMovedAside` is a test seam.
function releaseBytes(quarantinePath, digest, { onMovedAside, keepIfHeld = false } = {}) {
  const target = path.join(quarantinePath, digest);
  const aside = `${target}${RELEASING_INFIX}${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fsSync.renameSync(target, aside);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (onMovedAside) onMovedAside();
  let keep;
  try {
    keep =
      isRefused(quarantinePath, digest) || (keepIfHeld && hasHoldSidecar(quarantinePath, digest));
  } catch (err) {
    restoreAside(aside, target);
    throw err;
  }
  if (keep) {
    restoreAside(aside, target);
    return false;
  }
  fsSync.rmSync(aside, { force: true });
  return true;
}

// Aside copies left by a releaser that died mid-release: kept (as the
// digest's bytes) when the digest is refused or a hold sidecar names it,
// deleted otherwise. A hold may land its sidecar after the releaser moved the
// bytes aside, so the copy may be the only one a hold is waiting on. A copy
// whose digest cannot be checked is left for the next sweep.
function sweepReleasing(quarantinePath, computeDigest, logger) {
  let names;
  try {
    names = fsSync.readdirSync(quarantinePath);
  } catch {
    return;
  }
  for (const name of names) {
    const at = name.indexOf(RELEASING_INFIX);
    if (at <= 0) continue;
    const digest = name.slice(0, at);
    const aside = path.join(quarantinePath, name);
    const target = path.join(quarantinePath, digest);
    try {
      if (!isRefused(quarantinePath, digest) && !hasHoldSidecar(quarantinePath, digest)) {
        fsSync.rmSync(aside, { force: true });
        continue;
      }
      let current = null;
      try {
        current = fsSync.readFileSync(target);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (current && computeDigest(current) === digest) {
        fsSync.rmSync(aside, { force: true });
      } else {
        restoreAside(aside, target);
      }
    } catch (err) {
      logger.error(`ScanningStorageAdapter: could not sweep ${name}; left in place`, err);
    }
  }
}

// Dotfiles are temp files a live writer may own; asides belong to
// sweepReleasing; sidecars, records and item claims are not bytes.
function isOrphanCandidateName(name) {
  return !(
    name.startsWith('.') ||
    isClaimName(name) ||
    name.includes(RELEASING_INFIX) ||
    name.endsWith(HOLDS_SUFFIX) ||
    name.endsWith(COPIES_SUFFIX) ||
    name.endsWith(REFUSED_SUFFIX)
  );
}

// A dotfile left by writeFileAtomic, by name alone. Any other dotfile is not
// ours to remove.
function isCrashResidueTempName(name) {
  return TEMP_NAME_PATTERN.test(name);
}

// Milliseconds since a regular file was written; null for anything else
// (gone since the listing, a directory, a symlink), which is never touched.
function ageOfRegularFile(file, nowMs) {
  let stat;
  try {
    stat = fsSync.lstatSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return stat.isFile() ? nowMs - stat.mtimeMs : null;
}

function listEntries(quarantinePath) {
  try {
    return fsSync.readdirSync(quarantinePath);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Returns the age of the orphan it removed, or null when it left the file
// alone: too young, not plain bytes, or a hold or a refusal names it.
function removeIfOrphan(quarantinePath, name, { nowMs, minAgeMs, onMovedAside, protect }) {
  const ageMs = ageOfRegularFile(path.join(quarantinePath, name), nowMs);
  if (ageMs === null || ageMs <= minAgeMs) return null;
  if (protect && protect.has(name)) return null;
  if (isRefused(quarantinePath, name) || hasHoldSidecar(quarantinePath, name)) return null;
  return releaseBytes(quarantinePath, name, { keepIfHeld: true, onMovedAside }) ? ageMs : null;
}

// Returns the age of the temp file it removed, or null when it left the file
// alone: too young, or not a regular file. A temp file holds no verdict and is
// never served, so there is nothing to check beside its age. The name is
// unique to one write, so it cannot be a file written after the stat.
function removeIfCrashResidue(quarantinePath, name, { nowMs, minAgeMs }) {
  const file = path.join(quarantinePath, name);
  const ageMs = ageOfRegularFile(file, nowMs);
  if (ageMs === null || ageMs <= Math.max(minAgeMs, TEMP_MIN_AGE_FLOOR_MS)) return null;
  fsSync.rmSync(file, { force: true });
  return ageMs;
}

// Bytes with neither a hold sidecar nor a refusal record, older than
// `minAgeMs`, are what a crash between a hold's two writes leaves behind:
// nothing records which target path they were for, so they can only be
// removed. Removal goes through releaseBytes, which checks again after the
// move aside, so a hold or a refusal that lands meanwhile wins. Every
// failure on a file is logged and leaves it in place. `now` and
// `onMovedAside` are test seams. Throws when the directory cannot be
// listed, and returns how many orphans and temp files were removed.
//
// The same sweep removes crash-residue temp files (see isCrashResidueTempName):
// a regular file with exactly the name writeFileAtomic gives its temp file,
// older than `minAgeMs` and than TEMP_MIN_AGE_FLOOR_MS, because a crash between
// that write and its rename is the only way one stays.
// `protect` is a set of names the sweep never removes (the bytes of a family
// being lifted); it is read by the caller just before the sweep.
function sweepOrphans(quarantinePath, { minAgeMs, now = Date.now, logger, onMovedAside, protect }) {
  const entries = listEntries(quarantinePath);
  const nowMs = now();
  let removed = 0;
  for (const name of entries.filter(isCrashResidueTempName)) {
    try {
      const ageMs = removeIfCrashResidue(quarantinePath, name, { nowMs, minAgeMs });
      if (ageMs === null) continue;
      removed += 1;
      logger.error(`${TEMP_LOG_PREFIX} ${name} (${Math.round(ageMs)} ms old); removed`);
    } catch (err) {
      logger.error(`ScanningStorageAdapter: could not sweep temp file ${name}; left in place`, err);
    }
  }
  for (const name of entries.filter(isOrphanCandidateName)) {
    try {
      const ageMs = removeIfOrphan(quarantinePath, name, {
        nowMs,
        minAgeMs,
        onMovedAside,
        protect,
      });
      if (ageMs === null) continue;
      removed += 1;
      logger.error(`${ORPHAN_LOG_PREFIX} ${name} (${Math.round(ageMs)} ms old); removed`);
    } catch (err) {
      logger.error(
        `ScanningStorageAdapter: could not sweep orphan candidate ${name}; left in place`,
        err
      );
    }
  }
  return removed;
}

// A refusal that is a tier-one freeze can be lifted, and nothing else can:
// the record goes, so the digest is no longer refused, and the caller puts
// back what the freeze withheld. A seal (tier two) and a record that cannot
// be read are never lifted. Returns 'lifted', 'not-refused' or 'sealed'.
function liftFreeze(quarantinePath, digest) {
  const record = readRefusal(quarantinePath, digest);
  if (record === null) return 'not-refused';
  if (record.tier !== TIER_ONE) return 'sealed';
  fsSync.rmSync(refusalPath(quarantinePath, digest), { force: true });
  return 'lifted';
}

function compareText(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

// Every sealed tier-two item in the directory, as `{ items, skipped }`: `items`
// is one `{ item, sealedAt }` per item number, sorted by item, where `sealedAt`
// is the earliest among that number's records; `skipped` counts the records
// that could not be read, parsed or numbered. A record sealed before items
// existed has no number: it is given the next ones in sealedAt order (ties by
// file name), written back into its record, and the claim makes it stick.
// Never throws for one bad file.
function listSealedItems(quarantinePath) {
  let skipped = 0;
  const earliest = new Map();
  const addItem = (item, sealedAt) => {
    const seen = earliest.get(item);
    if (seen === undefined || compareText(sealedAt, seen) < 0) earliest.set(item, sealedAt);
  };
  const unnumbered = [];
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(REFUSED_SUFFIX))) {
    const file = path.join(quarantinePath, name);
    let record;
    try {
      record = parseRecord(file);
    } catch {
      skipped += 1;
      continue;
    }
    if (tierOfRecord(record) !== TIER_TWO) continue;
    if (
      typeof record.sealedAt !== 'string' ||
      (record.item !== undefined && !isItemNumber(record.item))
    ) {
      skipped += 1;
    } else if (record.item === undefined) {
      unnumbered.push({ file, name, record });
    } else {
      addItem(record.item, record.sealedAt);
    }
  }
  if (unnumbered.length > 0) {
    unnumbered.sort(
      (a, b) => compareText(a.record.sealedAt, b.record.sealedAt) || compareText(a.name, b.name)
    );
    for (const entry of unnumbered) {
      try {
        const item = claimNextItem(quarantinePath);
        writeFileAtomicSync(entry.file, JSON.stringify({ ...entry.record, item }));
        addItem(item, entry.record.sealedAt);
      } catch {
        skipped += 1;
      }
    }
  }
  const items = [...earliest.entries()]
    .map(([item, sealedAt]) => ({ item, sealedAt }))
    .sort((a, b) => a.item - b.item);
  return { items, skipped };
}

// ---- The copy ledger -------------------------------------------------------
//
// One upload becomes several objects: Ghost stores the processed image and an
// untouched `_o` original, and later (or at once, on a bucket) a responsive
// derivative per size and format. They share a name and nothing else: their
// bytes, so their digests, differ. A freeze that reached only the bytes a
// verdict named would leave the others served, so every write is recorded
// here under a family key built from its path alone.

const SIZE_DIR = /^size\/[^/]+\//;
const FORMAT_DIR = /^format\/[^/]+\//;

// The path an object sits at, relative to the storage root, with the parts
// that tell copies of one upload apart taken off: the root, the `size/<w>/`
// and `format/<f>/` directories a derivative sits under, and the `_o` before
// the extension an original carries.
function familyKeyOf(storedPath, storageRoot) {
  let relative = String(storedPath).split(path.sep).join('/').replace(/^\/+/, '');
  const root = String(storageRoot ?? '')
    .split(path.sep)
    .join('/')
    .replace(/^\/+|\/+$/g, '');
  if (root !== '' && relative.startsWith(`${root}/`)) relative = relative.slice(root.length + 1);
  relative = relative.replace(SIZE_DIR, '').replace(FORMAT_DIR, '');
  const ext = path.posix.extname(relative);
  const stem = relative.slice(0, relative.length - ext.length).replace(/_o$/, '');
  return `${stem}${ext}`;
}

function ledgerPath(quarantinePath, owner, familyKey) {
  const id = crypto.createHash('sha256').update(`${owner}\0${familyKey}`).digest('hex');
  return path.join(quarantinePath, `${id}${COPIES_SUFFIX}`);
}

// A missing ledger is null; one that exists and cannot be read as a ledger
// throws, so no caller takes "cannot tell" for "nothing frozen". The adapter
// answers a path frozen when the ledger it would be in is unreadable.
function readLedger(file) {
  let raw;
  try {
    raw = fsSync.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`copy ledger ${path.basename(file)} cannot be parsed`);
  }
  if (!parsed || !Array.isArray(parsed.copies)) {
    throw new Error(`copy ledger ${path.basename(file)} has no list of copies`);
  }
  return parsed;
}

// Adds a digest to `kept`: the other pictures of this path that a freeze may
// have sealed. A lift undoes their records with the copy's own.
function keepWith(copy, digest) {
  copy.kept = [...new Set([...(copy.kept ?? []), digest])];
}

// Whether a path of this entry held `digest` before it was written again. The
// sizes made from that picture can still show it under their own names.
function supersededBy(copy, digest) {
  return (copy.past ?? []).includes(digest);
}

// Every digest a copy's entry names: what its path holds, and what is kept.
function digestsOfCopy(copy) {
  return [copy.digest, ...(copy.kept ?? [])];
}

// Opens a copy's entry: its path has been written. The mark is new each time,
// so a takedown that began before this write cannot close the entry after it.
function openEntry(copy) {
  delete copy.withheld;
  copy.opened = crypto.randomBytes(6).toString('hex');
}

// Remembers that `storedPath` now holds the bytes named `digest`. Synchronous
// from read to write, so two writers in one process cannot lose each other's
// entry; the rename inside writeFileAtomicSync covers a reader in another.
// `askedAt` is when the picture was last asked about; an upload has just been,
// so it starts at now. See copiesToRecheck().
function recordCopy(
  quarantinePath,
  owner,
  storageRoot,
  storedPath,
  digest,
  nowIso = new Date().toISOString()
) {
  const family = familyKeyOf(storedPath, storageRoot);
  const file = ledgerPath(quarantinePath, owner, family);
  fsSync.mkdirSync(quarantinePath, { recursive: true });
  const ledger = readLedger(file) ?? { owner, family, copies: [] };
  let copy = ledger.copies.find((c) => c.path === storedPath);
  if (copy === undefined) {
    copy = { path: storedPath };
    ledger.copies.push(copy);
  } else if (copy.digest !== digest) {
    // The picture this one replaces may be matched later: the match must find
    // this family.
    copy.past = [...new Set([...(copy.past ?? []), copy.digest])];
    // It may already be sealed: a lift must find it.
    if (ledger.frozen) keepWith(copy, copy.digest);
  }
  copy.digest = digest;
  copy.askedAt = nowIso;
  // The path has just been written, so it serves what was written: a
  // frozen family's copy is owed a takedown again.
  openEntry(copy);
  writeFileAtomicSync(file, JSON.stringify(ledger));
  return family;
}

// The copies of this owner that a re-check may ask about: every copy in a
// family that is not frozen, oldest `askedAt` first. A copy with no `askedAt`
// (a ledger an older release wrote) counts as oldest of all. Ledgers that
// cannot be read are skipped here, as they cannot be tied to an owner.
function listCopiesToRecheck(quarantinePath, owner) {
  const queue = [];
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(COPIES_SUFFIX))) {
    let ledger;
    try {
      ledger = readLedger(path.join(quarantinePath, name));
    } catch {
      continue;
    }
    if (ledger === null || ledger.owner !== owner || ledger.frozen) continue;
    for (const copy of ledger.copies) {
      if (copy.withheld) continue;
      queue.push({
        path: copy.path,
        digest: copy.digest,
        askedAt: typeof copy.askedAt === 'string' ? copy.askedAt : null,
      });
    }
  }
  // Array.prototype.sort is stable, so ties keep the order of the ledgers.
  return queue.sort((a, b) => {
    const x = a.askedAt ?? '';
    const y = b.askedAt ?? '';
    if (x === y) return 0;
    return x < y ? -1 : 1;
  });
}

// Sets `askedAt` on the copy at `storedPath`. The ledger is read again straight
// before the write, so an entry added while a re-check was reading the bytes
// is kept. Changes nothing, and returns false, when the copy has no entry or
// its family is frozen. A ledger that cannot be read throws.
function markCopyAsked(quarantinePath, owner, storageRoot, storedPath, nowIso) {
  const file = ledgerPath(quarantinePath, owner, familyKeyOf(storedPath, storageRoot));
  const ledger = readLedger(file);
  if (ledger === null || ledger.owner !== owner || ledger.frozen) return false;
  const copy = ledger.copies.find((c) => c.path === storedPath);
  if (!copy) return false;
  copy.askedAt = nowIso;
  writeFileAtomicSync(file, JSON.stringify(ledger));
  return true;
}

// Every ledger of this owner that holds or keeps a copy named `digest`, or is
// `family`'s own. A directory that cannot be listed is empty, so a freeze on a
// host that never stored anything finds nothing and does not throw.
function familiesToFreeze(quarantinePath, owner, { digest, family }) {
  const found = [];
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(COPIES_SUFFIX))) {
    const file = path.join(quarantinePath, name);
    let ledger;
    try {
      ledger = readLedger(file);
    } catch {
      // Cannot be tied to a family or a digest; frozenOf() still answers
      // frozen for any path whose own ledger this is.
      continue;
    }
    if (ledger === null || ledger.owner !== owner) continue;
    // A digest only superseded here counts where the family has another copy
    // that could be a size made from it. A lone path holds only its new picture.
    const named = (c) =>
      digestsOfCopy(c).includes(digest) || (ledger.copies.length > 1 && supersededBy(c, digest));
    if (ledger.family === family || ledger.copies.some(named)) {
      found.push({ file, ledger });
    }
  }
  return found;
}

// Writes a ledger back, whole and atomically.
function writeLedger(file, ledger) {
  writeFileAtomicSync(file, JSON.stringify(ledger));
}

// A family is frozen once any of its copies matched. Recorded in the ledger so
// a restart still answers absent for every path in it. A seal is never
// replaced by a freeze. `match` is the family's own match: its tier, its
// classification and match type, and the item its seal carries (null when none).
// A ledger written before match type and item were recorded has no `matchType`
// key; a copy withheld from it is sealed at tier two, the kind never lifted.
function markFamilyFrozen(file, ledger, match) {
  const already = ledger.frozen;
  const frozen =
    already && already.tier === TIER_TWO
      ? already
      : {
          tier: match.tier,
          classification: match.classification ?? null,
          matchType: match.matchType ?? null,
          item: Number.isInteger(match.item) && match.item >= 1 ? match.item : null,
        };
  const next = { ...ledger, frozen };
  writeLedger(file, next);
  return next;
}

// Freezes a family, reading its ledger straight before the write, so entries
// added since the caller last read it are kept. Null when the ledger is gone.
// A match overrides a lift, whether that lift stopped part way or still runs:
// the lifting mark comes off, and no copy counts as withheld, because the lift
// may have written any of them back. `liftEnded` says that happened.
function freezeFamily(file, match) {
  const ledger = readLedger(file);
  if (ledger === null) return null;
  const liftEnded = Boolean(ledger.lifting);
  if (liftEnded) {
    delete ledger.lifting;
    for (const copy of ledger.copies) openEntry(copy);
  }
  return { ...markFamilyFrozen(file, ledger, match), liftEnded };
}

// Marks withheld the entries that still are what the takedown dealt with: same
// path and digest, and not opened since. The ledger is read again first and
// nothing else in it changes. Returns the copies whose entry was opened
// meanwhile, which stay open and are owed another takedown.
function markCopiesWithheld(file, copies) {
  const ledger = readLedger(file);
  if (ledger === null) return [];
  const reopened = [];
  for (const dealtWith of copies) {
    const copy = ledger.copies.find((c) => c.path === dealtWith.path);
    if (
      copy !== undefined &&
      copy.digest === dealtWith.digest &&
      copy.askedAt === dealtWith.askedAt &&
      copy.opened === dealtWith.opened
    ) {
      copy.withheld = true;
    } else reopened.push(dealtWith);
  }
  writeLedger(file, ledger);
  return reopened;
}

// The ledger entry of a stored path as it is on disk now, or null.
function entryOf(quarantinePath, owner, storageRoot, storedPath) {
  const ledger = readLedger(
    ledgerPath(quarantinePath, owner, familyKeyOf(storedPath, storageRoot))
  );
  return ledger?.copies.find((c) => c.path === storedPath) ?? null;
}

// Says in the entry of `storedPath` that a picture named `digest` is kept with
// it. Written before the picture is sealed, so a lift always finds the record.
function keepWithCopy(quarantinePath, owner, storageRoot, storedPath, digest) {
  const file = ledgerPath(quarantinePath, owner, familyKeyOf(storedPath, storageRoot));
  const ledger = readLedger(file);
  const copy = ledger?.copies.find((c) => c.path === storedPath);
  if (copy === undefined) throw new Error('the copy has no ledger entry');
  if (digestsOfCopy(copy).includes(digest)) return;
  keepWith(copy, digest);
  writeLedger(file, ledger);
}

// Takes the freeze off a family and says each copy at `paths` is back where it
// was. The ledger is read again straight before the write, so an entry added
// while the copies were being put back is kept. Only ever called after
// liftFreeze() has agreed every record is tier one, and after every copy has
// read back whole. Clears the lifting mark too.
function unfreezeFamily(file, paths) {
  const ledger = readLedger(file);
  if (ledger === null) return;
  const { frozen: _frozen, lifting: _lifting, ...rest } = ledger;
  writeLedger(file, {
    ...rest,
    copies: ledger.copies.map((copy) => {
      if (!paths.includes(copy.path)) return copy;
      const { withheld: _withheld, kept: _kept, ...back } = copy;
      return back;
    }),
  });
}

// Marks a family as being lifted, or clears the mark, reading the ledger again
// first. While marked, a pass and a freeze leave the family alone, and the
// sweep keeps the bytes of its copies. Returns the ledger written, or null.
function markFamilyLifting(file, lifting) {
  const ledger = readLedger(file);
  if (ledger === null) return null;
  const next = { ...ledger };
  if (lifting) next.lifting = true;
  else delete next.lifting;
  writeLedger(file, next);
  return next;
}

// Opens the entries of the copies at `paths`: their bytes are back on the
// served path, so the next pass takes them down again.
function markCopiesServed(file, paths) {
  const ledger = readLedger(file);
  if (ledger === null) return;
  for (const copy of ledger.copies) {
    if (paths.includes(copy.path)) openEntry(copy);
  }
  writeLedger(file, ledger);
}

// Whether the family's ledger file still carries the lifting mark. An
// unreadable ledger does not.
function isLifting(file) {
  try {
    return Boolean(readLedger(file)?.lifting);
  } catch {
    return false;
  }
}

// Whether the family's ledger file still says frozen and not being lifted. An
// unreadable ledger is not frozen here: nothing may be taken down on a ledger
// that cannot be read.
function stillFrozen(file) {
  try {
    const ledger = readLedger(file);
    return ledger !== null && Boolean(ledger.frozen) && !ledger.lifting;
  } catch {
    return false;
  }
}

// The frozen families of this owner that still hold a copy not marked
// withheld, each as { file, ledger } as read now. A family being lifted is
// left alone. A ledger that cannot be read is skipped, as in listCopiesToRecheck().
function openFrozenFamilies(quarantinePath, owner) {
  const open = [];
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(COPIES_SUFFIX))) {
    const file = path.join(quarantinePath, name);
    let ledger;
    try {
      ledger = readLedger(file);
    } catch {
      continue;
    }
    if (ledger === null || ledger.owner !== owner || !ledger.frozen || ledger.lifting) continue;
    if (ledger.copies.some((c) => !c.withheld)) open.push({ file, ledger });
  }
  return open;
}

// The frozen families of this owner whose lifting mark is set, each as
// { file, ledger }. Read at start-up, where a mark that is still there means a
// lift stopped part way. A ledger that cannot be read is skipped.
function liftingFamilies(quarantinePath, owner) {
  const found = [];
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(COPIES_SUFFIX))) {
    const file = path.join(quarantinePath, name);
    let ledger;
    try {
      ledger = readLedger(file);
    } catch {
      continue;
    }
    if (ledger === null || ledger.owner !== owner || !ledger.lifting) continue;
    found.push({ file, ledger });
  }
  return found;
}

// The digests of every copy in a family of this owner that is being lifted.
// The orphan sweep keeps these bytes: a lift that stops part way still needs them.
function digestsBeingLifted(quarantinePath, owner) {
  const digests = new Set();
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(COPIES_SUFFIX))) {
    let ledger;
    try {
      ledger = readLedger(path.join(quarantinePath, name));
    } catch {
      continue;
    }
    if (ledger === null || ledger.owner !== owner || !ledger.lifting) continue;
    for (const copy of ledger.copies) digestsOfCopy(copy).forEach((d) => digests.add(d));
  }
  return digests;
}

// Every digest a frozen family of this owner names, on any copy: the bytes
// kept beside a match with no record of their own. The orphan sweep leaves them.
function digestsKeptByLedgers(quarantinePath, owner) {
  const digests = new Set();
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(COPIES_SUFFIX))) {
    let ledger;
    try {
      ledger = readLedger(path.join(quarantinePath, name));
    } catch {
      continue;
    }
    if (ledger === null || ledger.owner !== owner || !ledger.frozen) continue;
    for (const copy of ledger.copies) digestsOfCopy(copy).forEach((d) => digests.add(d));
  }
  return digests;
}

// Every refusal record in quarantine that reads, as { digest, record }.
function refusedRecordsOf(quarantinePath) {
  const found = [];
  for (const name of listEntries(quarantinePath).filter((n) => n.endsWith(REFUSED_SUFFIX))) {
    const digest = name.slice(0, -REFUSED_SUFFIX.length);
    const record = readRefusal(quarantinePath, digest);
    if (record !== null) found.push({ digest, record });
  }
  return found;
}

// The freeze state of the family a stored path belongs to, read from disk now:
// { frozen, lifting }, or null when there is no ledger. Throws on a ledger that
// cannot be read.
function freezeStateOf(quarantinePath, owner, storageRoot, storedPath) {
  const ledger = readLedger(
    ledgerPath(quarantinePath, owner, familyKeyOf(storedPath, storageRoot))
  );
  if (ledger === null) return null;
  return { frozen: Boolean(ledger.frozen), lifting: Boolean(ledger.lifting) };
}

// What froze the family `storedPath` belongs to, or null when nothing did.
// Throws on a ledger that cannot be read, so the caller decides what an
// unreadable answer means.
function frozenOf(quarantinePath, owner, storageRoot, storedPath) {
  const ledger = readLedger(
    ledgerPath(quarantinePath, owner, familyKeyOf(storedPath, storageRoot))
  );
  return ledger !== null && ledger.frozen ? ledger.frozen : null;
}

module.exports = {
  COPIES_SUFFIX,
  familyKeyOf,
  recordCopy,
  listCopiesToRecheck,
  markCopyAsked,
  familiesToFreeze,
  markFamilyFrozen,
  freezeFamily,
  markCopiesWithheld,
  entryOf,
  keepWithCopy,
  digestsOfCopy,
  supersededBy,
  recordRefusal,
  writeLedger,
  unfreezeFamily,
  frozenOf,
  stillFrozen,
  isLifting,
  openFrozenFamilies,
  markFamilyLifting,
  markCopiesServed,
  digestsBeingLifted,
  digestsKeptByLedgers,
  refusedRecordsOf,
  liftingFamilies,
  freezeStateOf,
  liftFreeze,
  REFUSED_SUFFIX,
  HOLDS_SUFFIX,
  SPLIT_ASIDE_NAME,
  ORPHAN_LOG_PREFIX,
  TEMP_LOG_PREFIX,
  TEMP_MIN_AGE_FLOOR_MS,
  quarantineBytes,
  quarantinedBytesMatch,
  writeFileAtomic,
  writeFileAtomicSync,
  isRefused,
  readRefusal,
  sealRefusal,
  listSealedItems,
  releaseBytes,
  sweepReleasing,
  sweepOrphans,
  RELEASING_INFIX,
};
