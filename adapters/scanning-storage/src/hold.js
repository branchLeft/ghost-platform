'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');

const {
  quarantineBytes,
  quarantinedBytesMatch,
  writeFileAtomicSync,
  isRefused,
  sealRefusal,
  releaseBytes,
  sweepReleasing,
  sweepOrphans,
  digestsBeingLifted,
  digestsKeptByLedgers,
  HOLDS_SUFFIX,
  SPLIT_ASIDE_NAME,
} = require('./quarantine');

// Incidental, like the verdict budget in checks.js: how often a held digest
// is re-asked, not whether it is re-asked at all.
const DEFAULT_RETRY_INTERVAL_MS = 2000;
// Per site: the bytes and the files that may wait for a verdict at once. A
// site at its limit refuses new holds (HoldCapacityError); it never drops a
// hold or a sealed record to make room, and another site has its own limit.
const DEFAULT_MAX_HELD_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_HELD_FILES = 1000;

class HoldCapacityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HoldCapacityError';
    this.code = 'HOLD_CAPACITY';
  }
}
// Incidental, like the retry interval: how long a write to the wrapped
// adapter may stay unsettled before it counts as failed. It only turns
// "waits forever" into "failed", never changes what is written or allowed.
const DEFAULT_WRITE_TIMEOUT_MS = 60_000;
// The largest delay setTimeout honours; anything above it fires after 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// A ceiling on the INTERVAL, never on how long a hold lives -- the design
// means held forever if the verdict never resolves. This bounds the polling rate
// during a prolonged outage without ever giving up on an item.
const DEFAULT_MAX_RETRY_INTERVAL_MS = 60_000;
// A bound on consecutive retries that FAIL (a throw from the filesystem or a
// promote/refuse callback), not on retries that are merely still waiting for
// a verdict. Past it the hold is stuck: kept, no further promotion attempted, and logged.
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 8;
// How old quarantined bytes with no sidecar and no refusal record must be
// before the sweep removes them. It has to dwarf the write timeout and any
// pause between a hold's two writes, so no live writer is ever mistaken for
// a crashed one; see the README's "Orphaned bytes".
const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60_000;
// How often the sweep runs after start-up. Incidental: a shorter interval
// only finds an orphan sooner, since the minimum age is what protects writers.
const DEFAULT_ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;
// Every stuck hold is logged with this prefix, at the moment it sticks and
// again on every restart that finds it, so a log search or alert has one
// fixed string to match.
const STUCK_LOG_PREFIX = 'ScanningStorageAdapter: hold stuck';
// Logged when an upload request's own write to the wrapped adapter times out.
const REQUEST_WRITE_TIMEOUT_LOG_PREFIX = 'ScanningStorageAdapter: request write timed out';

// What an onAllow answers when its target cannot take the upload for now. The
// upload stays held for that target; it is not a failed retry.
const HOLD_STILL_PENDING = Symbol('hold-still-pending');

// The errors withWriteTimeout raised, so a caller can tell its timeout from
// a storage error whose message happens to read the same.
const writeTimeoutErrors = new WeakSet();

// A budget that is not a finite number in (0, 2147483647] would make
// setTimeout fire at once or never, so it falls back to the default.
function resolveLimit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function resolveTimerMs(value, fallback) {
  const usable =
    typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TIMER_DELAY_MS;
  return usable ? value : fallback;
}

function resolveWriteTimeoutMs(value) {
  return resolveTimerMs(value, DEFAULT_WRITE_TIMEOUT_MS);
}

// Rejects once `ms` pass with the write still unsettled. The write itself
// cannot be cancelled and may still land later.
function withWriteTimeout(promise, ms) {
  const write = Promise.resolve(promise);
  write.catch(() => {});
  let timer;
  const timedOut = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`write timed out after ${ms} ms`);
      writeTimeoutErrors.add(err);
      reject(err);
    }, ms);
  });
  return Promise.race([write, timedOut]).finally(() => clearTimeout(timer));
}

function isWriteTimeoutError(err) {
  return writeTimeoutErrors.has(err);
}

// Runs every blocking check against a buffer and returns the first
// non-allow decision, or {decision: 'allow'} once every check clears it.
// Shared by the synchronous scan and a held item's later retries, so a
// retry is judged by exactly the policy a live upload would be.
async function evaluate(checks, policy, buffer, options = {}) {
  for (const check of checks) {
    const verdict = await check.run({ buffer, ...options });
    const decision = policy.decide(verdict, { kind: check.kind });
    if (decision !== 'allow') {
      return { decision, verdict };
    }
  }
  return { decision: 'allow', verdict: null };
}

function sidecarPath(quarantinePath, digest) {
  return path.join(quarantinePath, `${digest}${HOLDS_SUFFIX}`);
}

// The sidecar is a directory, `<digest>.holds.json/`, holding one entry
// file per holder: {"owner": "<owner>", "targets": ["<targetPath>", ...],
// "stuck"?: {"reason": "..."}}. A holder is one registry in one process,
// so the three features of one Ghost, and both colours of a swap, each
// write only their own file and never read-modify-write another's. Only
// presence of the directory is what quarantine.js checks before removing
// bytes, and rmdir removes it only when no entry is left, atomically.
function holderFileName() {
  return `${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`;
}

// Dotfiles are a writer's temp files, never an entry.
function holderNames(dir) {
  try {
    return fsSync
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Returns null when the entry is gone; throws when it names no owner.
function readHolderSync(file) {
  let raw;
  try {
    raw = fsSync.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof parsed.owner !== 'string' ||
    parsed.owner.length === 0
  ) {
    throw new Error('hold sidecar entry names no owner');
  }
  return parsed;
}

function hasTargets(holder) {
  return (
    Array.isArray(holder.targets) &&
    holder.targets.length > 0 &&
    holder.targets.every((t) => typeof t === 'string')
  );
}

// A releaser's rmdir can remove the directory between the mkdir and the
// temp file's creation; the write then finds no directory and makes it
// again. Once the temp file exists the directory is not empty, so no rmdir
// can remove it. A sidecar that is a regular file (one this code cannot
// attribute) is never overwritten: it may be someone's pending hold.
function writeHolderSync(dir, name, data) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fsSync.mkdirSync(dir, { recursive: true });
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw new Error('hold sidecar is a file, not a directory of owners; left untouched');
      }
      throw err;
    }
    try {
      writeFileAtomicSync(path.join(dir, name), data);
      return;
    } catch (err) {
      if (err.code !== 'ENOENT' || attempt >= 8) throw err;
    }
  }
}

// True when the directory is gone. rmdir fails on any entry, so an entry
// being written, or another holder's, keeps it.
function removeIfEmptySync(dir) {
  try {
    fsSync.rmdirSync(dir);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    if (err.code === 'ENOTEMPTY' || err.code === 'EEXIST') return false;
    throw err;
  }
}

function bytesMatchSync(quarantinePath, digest, computeDigest) {
  try {
    return computeDigest(fsSync.readFileSync(path.join(quarantinePath, digest))) === digest;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

// An older release wrote the sidecar as one file, {"owners": {...},
// "stuck": {...}}, read-modify-written by every owner. At start-up it is
// split into one entry per owner. A directory cannot take the file's name,
// so the file is first renamed to a dotfile "aside" copy, then one entry per
// owner is written, then the aside copy is removed. The aside copy is the
// record of the split: a process that dies part way leaves it, and
// finishInterruptedSplitsSync completes the split from it, at the next
// start-up and before the orphan sweep, which would otherwise see old bytes
// with no sidecar and remove them. Entries have a name fixed by their owner,
// and one that exists is left, so finishing a split twice, or from two
// processes at once, writes each owner once.
function splitEntryName(owner) {
  return `split-${crypto.createHash('sha256').update(owner).digest('hex').slice(0, 16)}.json`;
}

function parseLegacySidecar(raw) {
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !parsed.owners ||
    typeof parsed.owners !== 'object' ||
    Array.isArray(parsed.owners)
  ) {
    throw new Error('hold sidecar has no owners map');
  }
  return parsed;
}

// Writes every owner's entry that is missing, puts the bytes back if a
// sweep or release removed them while no sidecar stood, then removes the
// aside copy. `bytes` were read, and matched their digest, by the caller.
function completeSplitSync(quarantinePath, digest, aside, parsed, bytes, computeDigest) {
  const dir = sidecarPath(quarantinePath, digest);
  for (const [owner, targets] of Object.entries(parsed.owners)) {
    const name = splitEntryName(owner);
    if (fsSync.existsSync(path.join(dir, name))) continue;
    const holder = { owner, targets };
    const stuck = parsed.stuck && parsed.stuck[owner];
    if (stuck) holder.stuck = stuck;
    writeHolderSync(dir, name, JSON.stringify(holder));
  }
  if (!bytesMatchSync(quarantinePath, digest, computeDigest)) {
    writeFileAtomicSync(path.join(quarantinePath, digest), bytes);
  }
  fsSync.rmSync(aside, { force: true });
}

function asideNamesSync(quarantinePath, onlyDigest) {
  let names;
  try {
    names = fsSync.readdirSync(quarantinePath);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const found = [];
  for (const name of names) {
    const match = SPLIT_ASIDE_NAME.exec(name);
    if (match && (onlyDigest === undefined || match[1] === onlyDigest)) {
      found.push({ name, digest: match[1] });
    }
  }
  return found;
}

// Finishes one interrupted split from its aside copy. Throws, leaving the
// copy in place, when the copy cannot be read or its bytes are missing or
// do not match their digest: it is then the only record of the hold.
function finishAsideSync(quarantinePath, { name, digest }, computeDigest) {
  const aside = path.join(quarantinePath, name);
  let raw;
  try {
    raw = fsSync.readFileSync(aside, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return; // another process finished it
    throw err;
  }
  const parsed = parseLegacySidecar(raw);
  const bytes = fsSync.readFileSync(path.join(quarantinePath, digest));
  if (computeDigest(bytes) !== digest) {
    throw new Error('the quarantined bytes do not match their digest');
  }
  completeSplitSync(quarantinePath, digest, aside, parsed, bytes, computeDigest);
}

// Start-up, and every orphan sweep, runs this first. One interrupted split
// failing is logged and leaves its aside copy; the others still finish.
function finishInterruptedSplitsSync(quarantinePath, computeDigest, logger) {
  for (const aside of asideNamesSync(quarantinePath)) {
    try {
      finishAsideSync(quarantinePath, aside, computeDigest);
    } catch (err) {
      logger.error(
        `ScanningStorageAdapter: could not finish splitting the hold sidecar for ${aside.digest}; its aside copy ${aside.name} is kept`,
        err
      );
    }
  }
}

// Throws, leaving the file in place, when it has no owners map or the bytes
// do not match their digest. A split another process has begun is finished
// first, so an owner never adopts a half-written directory.
function migrateSingleFileSidecarSync(quarantinePath, digest, computeDigest) {
  for (const aside of asideNamesSync(quarantinePath, digest)) {
    finishAsideSync(quarantinePath, aside, computeDigest);
  }
  const file = sidecarPath(quarantinePath, digest);
  const stat = fsSync.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return;
  const bytes = fsSync.readFileSync(path.join(quarantinePath, digest));
  if (computeDigest(bytes) !== digest) {
    throw new Error('the quarantined bytes do not match their digest');
  }
  const parsed = parseLegacySidecar(fsSync.readFileSync(file, 'utf8'));
  const asideName = `.${digest}${HOLDS_SUFFIX}.${holderFileName()}`;
  try {
    fsSync.renameSync(file, path.join(quarantinePath, asideName));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // Another process is splitting it: finish that split alongside it.
    for (const aside of asideNamesSync(quarantinePath, digest)) {
      finishAsideSync(quarantinePath, aside, computeDigest);
    }
    return;
  }
  // The bytes read above are what is put back if a sweep removed them
  // between the rename and the first entry landing.
  completeSplitSync(
    quarantinePath,
    digest,
    path.join(quarantinePath, asideName),
    parsed,
    bytes,
    computeDigest
  );
}

// A holder killed between making the directory and its entry landing
// leaves the directory empty, or holding only its temp file, and that would
// keep the bytes from the orphan sweep for good. A temp file older than
// `minAgeMs` is no live writer's; an empty directory is removed at once,
// which a live writer survives by making it again. Throws when the
// quarantine directory cannot be listed; logs anything else and leaves it.
function pruneAbandonedSidecarsSync(quarantinePath, { minAgeMs, nowMs, logger }) {
  let names;
  try {
    names = fsSync.readdirSync(quarantinePath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const name of names.filter((n) => n.endsWith(HOLDS_SUFFIX))) {
    const dir = path.join(quarantinePath, name);
    try {
      const entries = fsSync.readdirSync(dir);
      if (entries.some((entry) => !entry.startsWith('.'))) continue;
      for (const entry of entries) {
        const temp = path.join(dir, entry);
        const stat = fsSync.lstatSync(temp, { throwIfNoEntry: false });
        if (stat && stat.isFile() && nowMs - stat.mtimeMs > minAgeMs) {
          fsSync.rmSync(temp, { force: true });
        }
      }
      removeIfEmptySync(dir);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
      logger.error(`ScanningStorageAdapter: could not prune sidecar ${name}; left in place`, err);
    }
  }
}

// Tracks bytes accepted with no verdict yet. The quarantine directory, not
// this process's memory, is the source of truth, and a refusal by any owner
// is final for every owner: see the README's "The hold branch".
class HoldRegistry {
  constructor({
    checks,
    policy,
    quarantinePath,
    owner,
    computeDigest,
    retryIntervalMs = DEFAULT_RETRY_INTERVAL_MS,
    maxRetryIntervalMs = DEFAULT_MAX_RETRY_INTERVAL_MS,
    maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
    maxHeldBytes = DEFAULT_MAX_HELD_BYTES,
    maxHeldFiles = DEFAULT_MAX_HELD_FILES,
    writeTimeoutMs,
    orphanMinAgeMs,
    orphanSweepIntervalMs,
    now = Date.now,
    onBeforeHolderRelease,
    onBeforeBytesRelease,
    onBytesMovedAside,
    logger = console,
  }) {
    // Without an owner, a registry resuming after a restart would pick up
    // every feature's holds from a shared quarantine directory and promote
    // them through its own wrapped adapter -- into the wrong served tree.
    if (typeof owner !== 'string' || owner.length === 0) {
      throw new Error('HoldRegistry requires an owner naming where its holds promote to');
    }
    // Without it, bytes read back from quarantine could not be checked
    // against the digest they are filed under, and a truncated file would be
    // judged and promoted as if it were the upload.
    if (typeof computeDigest !== 'function') {
      throw new Error('HoldRegistry requires computeDigest(buffer) to verify quarantined bytes');
    }
    this.owner = owner;
    this.checks = checks;
    this.policy = policy;
    this.quarantinePath = quarantinePath;
    this.computeDigest = computeDigest;
    this.retryIntervalMs = retryIntervalMs;
    this.maxRetryIntervalMs = maxRetryIntervalMs;
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.maxHeldBytes = resolveLimit(maxHeldBytes, DEFAULT_MAX_HELD_BYTES);
    this.maxHeldFiles = resolveLimit(maxHeldFiles, DEFAULT_MAX_HELD_FILES);
    this.writeTimeoutMs = resolveWriteTimeoutMs(writeTimeoutMs);
    // A non-positive or non-numeric age would make the sweep treat a live
    // writer's bytes as abandoned, so it falls back to the default.
    this.orphanMinAgeMs = resolveTimerMs(orphanMinAgeMs, DEFAULT_ORPHAN_MIN_AGE_MS);
    this.orphanSweepIntervalMs = resolveTimerMs(
      orphanSweepIntervalMs,
      DEFAULT_ORPHAN_SWEEP_INTERVAL_MS
    );
    this.now = now;
    // Test seams for a release: before this holder's entry is removed,
    // before the bytes are moved aside, and with them moved aside.
    this.onBeforeHolderRelease = onBeforeHolderRelease;
    this.onBeforeBytesRelease = onBeforeBytesRelease;
    this.onBytesMovedAside = onBytesMovedAside;
    this.orphanSweepTimer = null;
    this.logger = logger;
    // This registry's own entry in every sidecar it writes.
    this.holderName = holderFileName();
    // digest -> { holds: [{targetPath, onAllow, onRefuse}], timer, intervalMs, failures }
    //
    // Keyed by digest, not by hold: the same content can be held twice from
    // two different calls before either resolves -- an unresized-derivative
    // request re-saving the exact bytes of a still-unverified original is a
    // real case, seen with resize disabled, not a contrived one. Both calls
    // share one verdict and one retry loop, but each keeps its own
    // targetPath and its own promote/refuse callback, so every place that
    // content was ever promised to a caller is written on promotion.
    this.entries = new Map();
    // Room promised to holds still writing their bytes: not yet in `entries`,
    // but counted against the limit so concurrent holds cannot overshoot it.
    this.reserved = new Set();
    // digest -> reason. Terminal for this process; persisted in the sidecar
    // so a restart does not quietly start the loop again.
    this.stuck = new Map();
  }

  isPending(digest) {
    return this.entries.has(digest);
  }

  isStuck(digest) {
    return this.stuck.has(digest);
  }

  stuckDigests() {
    return [...this.stuck.entries()].map(([digest, reason]) => ({ digest, reason }));
  }

  // Quarantines the bytes (exactly as a refusal does) and starts
  // polling if this digest is not already held. `onAllow(buffer)` and
  // `onRefuse()` are the caller's own backend-specific promotion/cleanup;
  // this registry owns only the bookkeeping and the retry loop, never
  // storage-adapter specifics.
  async hold(digest, buffer, { targetPath, onAllow, onRefuse }) {
    if (this.#joinExisting(digest, { targetPath, onAllow, onRefuse })) return;
    // Checked before any byte is written: a refused hold leaves nothing behind.
    // The room is reserved here, synchronously, so a concurrent hold() that
    // awaits below sees it taken and cannot pass the same check.
    this.#assertRoom(buffer.length);
    const reservation = { bytes: buffer.length };
    this.reserved.add(reservation);
    try {
      await this.#writeAndRegister(digest, buffer, { targetPath, onAllow, onRefuse });
    } finally {
      this.reserved.delete(reservation);
    }
  }

  async #writeAndRegister(digest, buffer, { targetPath, onAllow, onRefuse }) {
    // Bytes already on disk that match their digest are left alone (another
    // feature may be reading them); anything else -- nothing yet, or a copy
    // that does not hash to its name -- is replaced by the bytes in hand.
    if (!(await quarantinedBytesMatch(this.quarantinePath, digest, this.computeDigest))) {
      await quarantineBytes(this.quarantinePath, digest, buffer);
    }

    // A concurrent hold() of the same digest may have registered while this
    // one was writing.
    if (this.#joinExisting(digest, { targetPath, onAllow, onRefuse })) return;

    if (this.stuck.has(digest)) {
      // Terminal: the new target is recorded so an operator clearing the
      // stuck state gets it back on restart, but nothing retries it now.
      const own = readHolderSync(this.#ownEntry(digest));
      const targets = (own && hasTargets(own) && own.targets) || [];
      this.#writeOwnTargets(digest, [...targets, targetPath]);
      await this.#reconfirmBytes(digest, buffer);
      this.logger.error(
        `${STUCK_LOG_PREFIX} for ${digest} (owner ${this.owner}); a new upload of the same bytes stays held and unpromoted`
      );
      return;
    }

    this.#writeOwnTargets(digest, [targetPath]);
    await this.#reconfirmBytes(digest, buffer);
    // Another hold() of the same digest may have registered during the
    // reconfirm; this one joins it rather than replacing its entry.
    if (this.#joinExisting(digest, { targetPath, onAllow, onRefuse })) return;
    const entry = {
      holds: [{ targetPath, onAllow, onRefuse }],
      timer: null,
      intervalMs: this.retryIntervalMs,
      failures: 0,
    };
    entry.sinceMs = Date.now();
    entry.bytes = buffer.length;
    this.entries.set(digest, entry);
    this.#scheduleRetry(digest);
  }

  // Refuses a new hold once this registry's files or bytes would pass its
  // limit. Bytes of holds resumed from quarantine count at their size on disk.
  #assertRoom(incomingBytes) {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += entry.bytes || 0;
    let files = this.entries.size;
    for (const reservation of this.reserved) {
      files += 1;
      bytes += reservation.bytes;
    }
    if (files + 1 > this.maxHeldFiles || bytes + incomingBytes > this.maxHeldBytes) {
      throw new HoldCapacityError(
        `hold limit reached for owner ${this.owner}: ${files} files, ${bytes} bytes held`
      );
    }
  }

  // The orphan sweep may have removed bytes this hold found already on disk
  // and so did not write: it moves them aside before it looks for a sidecar.
  // Once the sidecar exists no sweep removes them, so a check after the
  // sidecar write settles it: put the bytes back if they are gone.
  async #reconfirmBytes(digest, buffer) {
    if (!(await quarantinedBytesMatch(this.quarantinePath, digest, this.computeDigest))) {
      await quarantineBytes(this.quarantinePath, digest, buffer);
    }
  }

  // What the metrics read: how many holds wait for a verdict, since when the
  // oldest has waited, and how many gave up retrying.
  heldSummary() {
    let oldestSinceMs = null;
    for (const entry of this.entries.values()) {
      if (oldestSinceMs === null || entry.sinceMs < oldestSinceMs) oldestSinceMs = entry.sinceMs;
    }
    return { count: this.entries.size, oldestSinceMs, stuck: this.stuck.size };
  }

  #joinExisting(digest, hold) {
    const existing = this.entries.get(digest);
    if (!existing) return false;
    existing.holds.push(hold);
    this.#writeOwnTargets(
      digest,
      existing.holds.map((h) => h.targetPath)
    );
    return true;
  }

  // Called synchronously from the adapter's constructor, before it can serve
  // a request. `buildCallbacks(targetPath)` returns what hold()'s caller
  // passes. Bytes are not read here; #retry reads them on its first tick.
  resumeFromQuarantine(buildCallbacks) {
    sweepReleasing(this.quarantinePath, this.computeDigest, this.logger);
    this.#sweepOrphansLogged();
    this.#startOrphanSweeps();
    let names;
    try {
      names = fsSync.readdirSync(this.quarantinePath);
    } catch {
      return; // no quarantine directory yet -- nothing to resume
    }

    for (const name of names) {
      if (!name.endsWith(HOLDS_SUFFIX)) continue;
      const digest = name.slice(0, -HOLDS_SUFFIX.length);
      if (this.entries.has(digest)) continue;
      if (!fsSync.existsSync(path.join(this.quarantinePath, digest))) {
        this.logger.error(
          `ScanningStorageAdapter: found a hold sidecar with no bytes behind it for ${digest}; skipping`
        );
        continue;
      }

      let adopted;
      try {
        migrateSingleFileSidecarSync(this.quarantinePath, digest, this.computeDigest);
        adopted = this.#adoptOwnersEntries(digest);
      } catch (err) {
        this.logger.error(
          `ScanningStorageAdapter: could not read the hold sidecar for ${digest}; leaving it held but unresumed`,
          err
        );
        continue;
      }
      // None of this owner's: another feature's hold, promoted by that
      // feature's own registry.
      if (!adopted) continue;
      const { targetPaths } = adopted;

      if (this.stuck.has(digest)) {
        const reason = this.stuck.get(digest);
        this.logger.error(
          `${STUCK_LOG_PREFIX} for ${digest} (owner ${this.owner}): ${reason}; not resumed`
        );
        continue;
      }

      const holds = targetPaths.map((targetPath) => ({
        targetPath,
        ...buildCallbacks(targetPath),
      }));
      this.entries.set(digest, {
        holds,
        timer: null,
        intervalMs: this.retryIntervalMs,
        failures: 0,
        sinceMs: this.#heldSinceMs(digest),
        bytes: this.#sizeOnDisk(digest),
      });
      this.#scheduleRetry(digest);
    }
  }

  // Takes over every entry this owner's earlier processes left (and the
  // other colour's, during a swap: both re-arm the same holds), as one entry
  // of this registry's own. Each is claimed by rename before it is read, so
  // a live process that rewrites its entry meanwhile writes a new file
  // rather than losing it, and removed only once this registry's entry is
  // written. An entry that cannot be read is logged and left: it keeps the
  // bytes. Returns null when no entry is this owner's.
  #adoptOwnersEntries(digest) {
    const dir = sidecarPath(this.quarantinePath, digest);
    const mine = [];
    for (const name of holderNames(dir)) {
      try {
        const holder = readHolderSync(path.join(dir, name));
        if (holder && holder.owner === this.owner) mine.push(name);
      } catch (err) {
        this.logger.error(
          `ScanningStorageAdapter: could not read hold sidecar entry ${name} for ${digest}; leaving it held but unresumed`,
          err
        );
      }
    }
    if (mine.length === 0) return null;

    const targetPaths = [];
    const claimed = [];
    let stuck = null;
    for (const name of mine) {
      const claim = path.join(dir, holderFileName());
      try {
        fsSync.renameSync(path.join(dir, name), claim);
      } catch (err) {
        if (err.code === 'ENOENT') continue; // released or claimed meanwhile
        throw err;
      }
      claimed.push(claim);
      const holder = readHolderSync(claim);
      if (!holder || holder.owner !== this.owner || !hasTargets(holder)) {
        throw new Error('empty or malformed sidecar entry');
      }
      for (const target of holder.targets) {
        if (!targetPaths.includes(target)) targetPaths.push(target);
      }
      if (holder.stuck && !stuck) stuck = holder.stuck;
    }
    if (targetPaths.length === 0) return null;
    if (stuck) this.stuck.set(digest, stuck.reason || 'unknown');
    this.#writeOwnTargets(digest, targetPaths);
    for (const claim of claimed) fsSync.rmSync(claim, { force: true });
    return { targetPaths };
  }

  // Never throws: it runs from the adapter's constructor and from a timer,
  // and a failed sweep must neither stop start-up nor kill the process.
  #sweepOrphansLogged() {
    try {
      // Interrupted splits first: old bytes with only an aside copy of their
      // sidecar look like orphans until the split is finished.
      finishInterruptedSplitsSync(this.quarantinePath, this.computeDigest, this.logger);
      // Pruned next, so bytes an abandoned sidecar was keeping are swept.
      pruneAbandonedSidecarsSync(this.quarantinePath, {
        minAgeMs: this.orphanMinAgeMs,
        nowMs: this.now(),
        logger: this.logger,
      });
      sweepOrphans(this.quarantinePath, {
        minAgeMs: this.orphanMinAgeMs,
        now: this.now,
        logger: this.logger,
        // The bytes of a family being lifted are its only record while the lift runs.
        protect: new Set([
          ...digestsBeingLifted(this.quarantinePath, this.owner),
          ...digestsKeptByLedgers(this.quarantinePath, this.owner),
        ]),
      });
    } catch (err) {
      this.logger.error('ScanningStorageAdapter: orphan sweep failed', err);
    }
  }

  #startOrphanSweeps() {
    if (this.orphanSweepTimer) return;
    this.orphanSweepTimer = setInterval(
      () => this.#sweepOrphansLogged(),
      this.orphanSweepIntervalMs
    );
    // Never keeps a test runner, or a Ghost worker with nothing else to
    // do, alive on this timer alone.
    this.orphanSweepTimer.unref();
  }

  // A resumed hold has no in-memory start time. The quarantined bytes are
  // written once, when the upload is first held, so their mtime is when the
  // wait began; the sidecar is rewritten whenever a target joins.
  #heldSinceMs(digest) {
    try {
      return fsSync.statSync(path.join(this.quarantinePath, digest)).mtimeMs;
    } catch {
      return Date.now();
    }
  }

  #scheduleRetry(digest) {
    const entry = this.entries.get(digest);
    if (!entry) return;
    const timer = setTimeout(() => {
      this.#retry(digest).catch((err) => this.#onRetryFailure(digest, err));
    }, entry.intervalMs);
    // Never keeps a test runner, or a Ghost worker with nothing else to
    // do, alive on this timer alone.
    if (typeof timer.unref === 'function') timer.unref();
    entry.timer = timer;
  }

  // A verdict that is genuinely still pending never reaches here --
  // evaluate() never throws (checks.js's own run() catches internally and
  // resolves to 'unavailable'). Anything that does is a real fault in a
  // promote/refuse callback or the filesystem. Promotion writes are
  // idempotent (content-addressed, deterministic target), so a bounded
  // number of backed-off repeats is safe; an unbounded one would hammer a
  // broken backend forever and hide the fault in a stream of identical lines.
  #onRetryFailure(digest, err) {
    const entry = this.entries.get(digest);
    if (!entry) return;
    entry.failures += 1;
    if (entry.failures >= this.maxConsecutiveFailures) {
      this.#markStuck(
        digest,
        `${entry.failures} consecutive retries failed; last error: ${err && err.message}`,
        err
      );
      return;
    }
    this.logger.error(
      `ScanningStorageAdapter: hold retry failed for ${digest} (${entry.failures} of ${this.maxConsecutiveFailures})`,
      err
    );
    entry.intervalMs = Math.min(entry.intervalMs * 2, this.maxRetryIntervalMs);
    this.#scheduleRetry(digest);
  }

  async #retry(digest) {
    // Always present: a retry is only ever scheduled for a digest that is
    // still in this map, and nothing removes it except #forget, which
    // clears the very timer that would fire this retry.
    const entry = this.entries.get(digest);

    if (isRefused(this.quarantinePath, digest)) {
      await this.#resolveRefused(digest, entry);
      return;
    }

    const buffer = await fs.readFile(path.join(this.quarantinePath, digest));
    if (this.computeDigest(buffer) !== digest) {
      // Bytes that do not hash to their name are not the upload: judging
      // them would put a verdict on the wrong content, and retrying cannot
      // repair them. A stuck hold stays stuck until an operator clears it
      // (README, "Stuck holds"); a later upload only rewrites the bytes.
      this.#markStuck(digest, 'the quarantined bytes do not match their digest');
      return;
    }

    const { decision, verdict } = await evaluate(this.checks, this.policy, buffer);

    if (decision === 'refuse') {
      // Sealed before any callback runs, so every other owner's next
      // retry sees the refusal even if this one fails partway.
      await sealRefusal(this.quarantinePath, digest, buffer, verdict, this.computeDigest);
      await this.#resolveRefused(digest, entry, { buffer, verdict });
      return;
    }

    if (decision === 'allow') {
      const waiting = [];
      for (const hold of entry.holds) {
        // Another owner can seal a refusal while an earlier promotion in
        // this loop is awaiting its backend.
        if (isRefused(this.quarantinePath, digest)) {
          await this.#resolveRefused(digest, entry);
          return;
        }
        const answer = await withWriteTimeout(hold.onAllow(buffer), this.writeTimeoutMs);
        if (answer === HOLD_STILL_PENDING) waiting.push(hold);
      }
      if (waiting.length === 0) {
        this.#forget(digest);
        this.#release(digest, { keepBytes: false });
        return;
      }
      // Only the targets still waiting stay, here and in the sidecar.
      entry.holds = waiting;
      this.#writeOwnTargets(
        digest,
        waiting.map((h) => h.targetPath)
      );
    }

    // Still 'hold' (or an out-of-scope 'flag', which this decorator never
    // produces through SafetyPolicy but must not crash a background retry
    // on): back off the interval, never the lifetime.
    entry.failures = 0;
    entry.intervalMs = Math.min(entry.intervalMs * 2, this.maxRetryIntervalMs);
    this.#scheduleRetry(digest);
  }

  // The bytes stay: they are the sealed record, indistinguishable from a
  // synchronous refusal. Nothing was ever written to a served location for
  // a hold, so onRefuse has nothing of this registry's to undo.
  async #resolveRefused(digest, entry, evidence) {
    for (const hold of entry.holds) {
      await hold.onRefuse(digest, evidence);
    }
    this.#forget(digest);
    this.#release(digest, { keepBytes: true });
  }

  #markStuck(digest, reason, err) {
    const entry = this.entries.get(digest);
    const targetPaths = entry ? entry.holds.map((h) => h.targetPath) : [];
    this.#forget(digest);
    this.stuck.set(digest, reason);
    try {
      this.#writeOwnTargets(digest, targetPaths);
    } catch (writeErr) {
      this.logger.error(
        `ScanningStorageAdapter: could not persist the stuck state for ${digest}`,
        writeErr
      );
    }
    this.logger.error(
      `${STUCK_LOG_PREFIX} for ${digest} (owner ${this.owner}): ${reason}; no further promotion will be attempted`,
      err
    );
  }

  #ownEntry(digest) {
    return path.join(sidecarPath(this.quarantinePath, digest), this.holderName);
  }

  // Writes this registry's own entry whole. No other holder's entry is
  // read or written, so there is no read-modify-write to interleave with.
  #writeOwnTargets(digest, targetPaths) {
    const holder = { owner: this.owner, targets: targetPaths };
    if (this.stuck.has(digest)) holder.stuck = { reason: this.stuck.get(digest) };
    writeHolderSync(
      sidecarPath(this.quarantinePath, digest),
      this.holderName,
      JSON.stringify(holder)
    );
  }

  // Removes this registry's entry, then the sidecar directory if no other
  // entry is in it, then (for a promotion) the bytes -- another holder
  // re-reads those bytes on its own next retry. The entry goes first, so
  // any entry present while the bytes are released is another holder's:
  // rmdir fails on it, and releaseBytes, which looks for the directory
  // after moving the bytes aside, puts them back for one that lands later.
  // Bytes a refusal record names are never removed. Otherwise best-effort:
  // a leftover file here is untidy, never unsafe.
  #release(digest, { keepBytes }) {
    try {
      if (this.onBeforeHolderRelease) this.onBeforeHolderRelease();
      fsSync.rmSync(this.#ownEntry(digest), { force: true });
      if (!removeIfEmptySync(sidecarPath(this.quarantinePath, digest))) return;
      if (!keepBytes) {
        if (this.onBeforeBytesRelease) this.onBeforeBytesRelease();
        releaseBytes(this.quarantinePath, digest, {
          keepIfHeld: true,
          onMovedAside: this.onBytesMovedAside,
        });
      }
    } catch (err) {
      this.logger.error(`ScanningStorageAdapter: quarantine cleanup failed for ${digest}`, err);
    }
  }

  #sizeOnDisk(digest) {
    try {
      return fsSync.statSync(path.join(this.quarantinePath, digest)).size;
    } catch {
      return 0;
    }
  }

  #forget(digest) {
    const entry = this.entries.get(digest);
    this.entries.delete(digest);
    if (entry && entry.timer) clearTimeout(entry.timer);
  }

  // Test/shutdown hygiene only: stops every pending retry without
  // resolving any of them. Never called from production code paths.
  stopAll() {
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    clearInterval(this.orphanSweepTimer);
    this.orphanSweepTimer = null;
  }
}

module.exports = {
  HoldRegistry,
  HoldCapacityError,
  HOLD_STILL_PENDING,
  evaluate,
  withWriteTimeout,
  isWriteTimeoutError,
  resolveWriteTimeoutMs,
  DEFAULT_WRITE_TIMEOUT_MS,
  DEFAULT_RETRY_INTERVAL_MS,
  DEFAULT_MAX_RETRY_INTERVAL_MS,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_ORPHAN_MIN_AGE_MS,
  DEFAULT_ORPHAN_SWEEP_INTERVAL_MS,
  HOLDS_SUFFIX,
  STUCK_LOG_PREFIX,
  REQUEST_WRITE_TIMEOUT_LOG_PREFIX,
};
