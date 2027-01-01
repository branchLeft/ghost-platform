'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { AsyncLocalStorage } = require('node:async_hooks');

const {
  readRefusal,
  markFamilyLifting,
  markCopiesServed,
  liftingFamilies,
  freezeStateOf,
  sealRefusal,
  quarantinedBytesMatch,
  listSealedItems,
  refusedRecordsOf,
  recordCopy,
  listCopiesToRecheck,
  markCopyAsked,
  familyKeyOf,
  familiesToFreeze,
  freezeFamily,
  markCopiesWithheld,
  entryOf,
  keepWithCopy,
  digestsOfCopy,
  supersededBy,
  recordRefusal,
  unfreezeFamily,
  liftFreeze,
  frozenOf,
  stillFrozen,
  isLifting,
  openFrozenFamilies,
  quarantineBytes,
} = require('./quarantine');
const { blankPicture } = require('./blank-picture');
const {
  AUDIENCE,
  buildRefusalError,
  buildScannerUnconfiguredError,
  buildVerdictPendingError,
  buildUncheckableError,
  buildVideoAudioRefusedError,
  buildNotImageRefusedError,
  buildPictureRefusedError,
  buildHoldFullError,
  buildCannotJudgeRefusedError,
  buildResizeDeclinedError,
  buildNamesFullError,
  buildNameLapsedError,
} = require('./refusal-error');
const { detectVideoAudioFamily, namesPictureBrand } = require('./media-kind');
const { isRecognisedImage, isUnreadPicture, storedPictureBytes } = require('./image-kind');
const { pictureExceedsLimits } = require('./pdq');
const { stampImageContentType } = require('./content-type');
const { HOLD_OR_FLAG_NOT_IMPLEMENTED, TIER_TWO } = require('./policy');
const {
  HoldRegistry,
  HoldCapacityError,
  evaluate,
  withWriteTimeout,
  isWriteTimeoutError,
  resolveWriteTimeoutMs,
  REQUEST_WRITE_TIMEOUT_LOG_PREFIX,
  HOLD_STILL_PENDING,
} = require('./hold');

// Fixed prefixes, so a log search or alert has one string to match.
const MATCH_LOG_PREFIX = 'ScanningStorageAdapter: MATCH';
const FREEZE_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: FREEZE_FAILED';
const FREEZE_INCOMPLETE_LOG_PREFIX = 'ScanningStorageAdapter: FREEZE_INCOMPLETE';
const FREEZE_COVERED_LOG_PREFIX = 'ScanningStorageAdapter: FREEZE_COVERED';
const BLANK_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: FREEZE_BLANK_FAILED';
const STALE_LIFT_LOG_PREFIX = 'ScanningStorageAdapter: LIFT_STALE';
const STALE_LIFT_CHECK_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: LIFT_STALE_CHECK_FAILED';
const WITHHOLD_PASS_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: WITHHOLD_PASS_FAILED';
// How often a pass looks again at frozen copies that are still served.
const DEFAULT_WITHHOLD_RETRY_MS = 60000;
// How long a write the store has not answered holds a takedown, from its start.
// After that the takedown goes on: a write that never answers must not leave a
// matched picture served until the process restarts.
const DEFAULT_OPEN_WRITE_CEILING_MS = 10 * 60 * 1000;
const LIFT_INCOMPLETE_LOG_PREFIX = 'ScanningStorageAdapter: FREEZE_LIFT_INCOMPLETE';
const HELD_PATH_FROZEN_LOG_PREFIX = 'ScanningStorageAdapter: HELD_PATH_FROZEN';
const COPY_LEDGER_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: COPY_LEDGER_FAILED';
const RECHECK_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: COPY_RECHECK_FAILED';

const DEFAULT_TREE_MAX_ENTRIES = 5000;
const DEFAULT_TREE_DEADLINE_MS = 30000;

// Every regular file under `rootDir`, in a stable order. A link, device,
// socket or any other entry is not bytes the checks can vouch for (a link
// would be followed by the copy that comes after), so it throws.
// More than `maxEntries` files and directories also throws: the extractor
// bounds bytes, not how many entries a tree has.
async function listTreeFiles(rootDir, maxEntries, buildError) {
  const found = [];
  const pending = [rootDir];
  let seen = 0;
  while (pending.length > 0) {
    const dir = pending.pop();
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      seen += 1;
      if (seen > maxEntries) {
        throw buildError();
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if (entry.isFile()) {
        found.push(full);
      } else {
        throw buildError();
      }
    }
  }
  return found;
}

// Lower-case base32 (a-z, 2-7): 22 symbols carry 110 bits, so a new upload's
// URL cannot be guessed from a neighbouring public one.
const NAME_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const NAME_RANDOM_CHARS = 22;

function randomNameComponent() {
  const bytes = crypto.randomBytes(NAME_RANDOM_CHARS);
  let out = '';
  for (const byte of bytes) {
    out += NAME_ALPHABET[byte & 31];
  }
  return out;
}

// Ghost saves a processed image first, then its untouched original under the
// STORED basename of the processed one plus `_o` (`<stored>_o<ext>`), and
// finds the original by that name. So the adapter remembers each stored
// basename it hands out, for a short, bounded while, and an upload named
// `<remembered>_o<ext>` keeps exactly that name, once. An `_o` name that
// follows no remembered name is an ordinary upload and gets its own component.
const STORED_NAME_WINDOW_MS = 60000;
const STORED_NAME_MAX_ENTRIES = 1000;
const ORIGINAL_SUFFIX = '_o';
// The 255-byte filename limit, less room for the `_o` Ghost appends and a
// wrapped adapter's own unique-name step.
const MAX_STORED_NAME_BYTES = 240;

// A name that is only an extension (`.jpg`) has none by path.extname's reading.
function splitName(name) {
  const ext = path.extname(name);
  if (ext === '' && /^\.[A-Za-z0-9]+$/.test(name)) {
    return { stem: '', ext: name };
  }
  return { stem: ext ? name.slice(0, -ext.length) : name, ext };
}

function truncateToBytes(text, maxBytes) {
  let out = '';
  let used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > maxBytes) {
      break;
    }
    out += char;
  }
  return out;
}

// `<stem>-<component>.<ext>`, the stem cut so the whole name fits. An original
// (`<stem>_o.<ext>`) is named from the same stem and component with `_o` after
// them, which is the name Ghost looks for beside the processed image.
function nameWithComponent(file, component, isOriginal) {
  const { stem, ext } = splitName(file.name);
  const base = isOriginal ? stem.slice(0, -ORIGINAL_SUFFIX.length) : stem;
  const room = MAX_STORED_NAME_BYTES - NAME_RANDOM_CHARS - 1 - Buffer.byteLength(ext);
  const kept = truncateToBytes(base, Math.max(0, room)) || 'upload';
  return `${kept}-${component}${isOriginal ? ORIGINAL_SUFFIX : ''}${ext}`;
}

// A file with no usable name is left alone for the wrapped adapter to reject
// or default as it always did.
function withRandomName(file) {
  if (!file || typeof file.name !== 'string' || file.name.length === 0) {
    return file;
  }
  return { ...file, name: nameWithComponent(file, randomNameComponent(), false) };
}

function pruneStoredNames(names, now) {
  for (const [name, entry] of names) {
    if (entry.expiresAt <= now) {
      names.delete(name);
    }
  }
}

function rememberStoredName(names, storedName, now = Date.now()) {
  if (typeof storedName !== 'string' || storedName.length === 0) {
    return;
  }
  pruneStoredNames(names, now);
  names.delete(storedName);
  if (names.size >= STORED_NAME_MAX_ENTRIES) {
    names.delete(names.keys().next().value);
  }
  names.set(storedName, { expiresAt: now + STORED_NAME_WINDOW_MS });
}

// True, and the entry is spent, when the file is `<remembered>_o<ext>`.
function takeOriginalOf(file, names, now = Date.now()) {
  pruneStoredNames(names, now);
  if (!file || typeof file.name !== 'string') {
    return false;
  }
  const { stem, ext } = splitName(file.name);
  if (!stem.endsWith(ORIGINAL_SUFFIX) || stem.length <= ORIGINAL_SUFFIX.length) {
    return false;
  }
  return names.delete(`${stem.slice(0, -ORIGINAL_SUFFIX.length)}${ext}`);
}

// Ghost's content importer asks getUniqueFileName() for each file's path,
// rewrites every post and image reference to it, and only later calls
// save(). So the name chosen there is reserved for that file (keyed by its
// temp path, directory and name), held until save() takes it or an hour
// passes, and refused outright when the table is full rather than letting a
// reference dangle later.
const RESERVATION_WINDOW_MS = 60 * 60 * 1000;
const RESERVATION_MAX_ENTRIES = 100000;

function reservationKey(file, targetDir) {
  return `${file.path || ''}\n${targetDir || ''}\n${file.name}`;
}

// Keys whose promise ran out before its save. A save of one is refused, not
// renamed, and stays refused until getUniqueFileName() promises that file a
// fresh name: Ghost's importer has already written the promised path into the
// references. A lapse is never evicted, because a forgotten lapse would let
// that file store under a fresh name and dangle those references silently.
// So the bound is on reservations and lapses together (see
// getUniqueFileName()), which refuses new promises when it is reached.
function rememberLapsed(lapsed, key) {
  lapsed.set(key, true);
}

function liveReservation(reservations, key, now = Date.now(), lapsed = null) {
  for (const [other, entry] of reservations) {
    if (entry.expiresAt <= now) {
      reservations.delete(other);
      if (lapsed) {
        rememberLapsed(lapsed, other);
      }
    }
  }
  return reservations.get(key)?.name;
}

// An imported processed image and its original arrive as two files,
// `photo.png` and `photo_o.png`, and Ghost finds the original of a stored
// `photo-<c>.png` at `photo-<c>_o.png`. Ghost's importer asks for every file's
// name at once, so neither is promised before the other asks. They are paired
// by what the two share: the directory they will be stored in, the temp
// directory the zip was extracted to (one per import, so another import's
// `photo.png` never matches), and the processed image's name. The first of the
// pair to ask picks the component, the second takes it, and the record goes.
// A record the second never claims is dropped after the same window as a
// promise, and the table is bounded, so a full one only leaves files unpaired.
const FAMILY_WINDOW_MS = RESERVATION_WINDOW_MS;

function isOriginalName(name) {
  const { stem } = splitName(name);
  return stem.endsWith(ORIGINAL_SUFFIX) && stem.length > ORIGINAL_SUFFIX.length;
}

function familyKey(file, targetDir) {
  const { stem, ext } = splitName(file.name);
  const processed = isOriginalName(file.name)
    ? `${stem.slice(0, -ORIGINAL_SUFFIX.length)}${ext}`
    : file.name;
  return `${targetDir || ''}\n${path.dirname(file.path)}\n${processed}`;
}

// The component this file should be named with, or null when it has none to
// share: its role in the family was already taken (a file promised afresh) or
// the table is full. `release` hands the role back when the ask fails.
function claimFamily(families, file, targetDir, maxEntries, now = Date.now()) {
  for (const [key, family] of families) {
    if (family.expiresAt > now) {
      break;
    }
    families.delete(key);
  }
  const role = isOriginalName(file.name) ? 'original' : 'processed';
  const key = familyKey(file, targetDir);
  let family = families.get(key);
  if (!family) {
    if (families.size >= maxEntries) {
      return null;
    }
    family = {
      component: randomNameComponent(),
      expiresAt: now + FAMILY_WINDOW_MS,
      taken: { original: false, processed: false },
    };
    families.set(key, family);
  }
  if (family.taken[role]) {
    return null;
  }
  family.taken[role] = true;
  if (family.taken.original && family.taken.processed) {
    families.delete(key);
  }
  return {
    component: family.component,
    isOriginal: role === 'original',
    release: () => {
      family.taken[role] = false;
      if (!families.has(key)) {
        families.set(key, family);
      }
    },
  };
}

// The reserved basename, spent, or undefined.
function takeReservation(reservations, key, now = Date.now(), lapsed = null) {
  const name = liveReservation(reservations, key, now, lapsed);
  reservations.delete(key);
  return name;
}

// What the wrapped adapter actually stored: the last segment of the URL it
// returned, falling back to the name it was given.
function storedBasename(url, fallback) {
  if (typeof url !== 'string') {
    return fallback;
  }
  return url.split(/[?#]/)[0].split('/').pop() || fallback;
}

// Icon variants. Ghost core rewrites a stored image's URL to its 256x256
// variant (`/content/images/size/w256h256/...`) for the settings API (Ghost
// admin and the Content API) and for the site's favicon link. On object
// storage the stored URL is absolute, so the rewrite stays on the bucket and
// the browser asks the bucket for the variant directly. Ghost's resize
// middleware, the only thing that writes a variant, never sees the request,
// and the bucket answers 403 for a key that was never written. So the
// decorator writes the variants when it stores an image (size-variants in
// README.md says why this, and not a Ghost patch or a URL change).
const ICON_SIZE_DIR = 'w256h256';
const ICON_SIZE = { width: 256, height: 256 };
// The resize bound Ghost's middleware uses.
const ICON_RESIZE_TIMEOUT_SECONDS = 10;
const ICON_VARIANT_FAILED_LOG_PREFIX = 'ScanningStorageAdapter: ICON_VARIANT_FAILED';
const ICON_VARIANTS_UNAVAILABLE_LOG_PREFIX = 'ScanningStorageAdapter: ICON_VARIANTS_UNAVAILABLE';
// A stored original Ghost keeps beside its processed upload (`name_o.png`).
const ORIGINAL_NAME_PATTERN = /_o\.[^./]+$/;

// The format blog-icon.js asks for when the icon's own type is not served
// as it is: a .jpg as jpeg, anything else that is not png or jpeg as png.
// null: the plain variant is the one it asks for.
function iconFormatFor(ext) {
  if (ext === '.png' || ext === '.jpeg') {
    return null;
  }
  return ext === '.jpg' ? 'jpeg' : 'png';
}

// The variants of one stored image that Ghost core asks the bucket for, as
// [format-or-null, ...]. Mirrors handle-image-sizes.js: a variant is only
// ever made where the middleware would make it, so a type it redirects to
// the original (an .ico, a plain .svg) gets none.
function iconVariantFormats(ext, imageTransform) {
  if (!imageTransform.canTransformFileExtension(ext)) {
    return [];
  }
  const formats = [];
  if (imageTransform.shouldResizeFileExtension(ext)) {
    formats.push(null);
  }
  const format = iconFormatFor(ext);
  if (format !== null && imageTransform.canTransformToFormat(format)) {
    formats.push(format);
  }
  return formats;
}

// A read that found nothing at the path. Anything else is a failure to read,
// which never lets a copy count as gone.
function isNotFound(error) {
  return (
    error?.code === 'ENOENT' ||
    error?.code === 'NoSuchKey' ||
    error?.name === 'NotFoundError' ||
    error?.statusCode === 404 ||
    error?.$metadata?.httpStatusCode === 404
  );
}

// One queue per quarantine folder and owner, for the whole process: a freeze, a
// withholding pass and a lift of the same families never interleave, whichever
// instance asked. A task that runs inside the queue and asks for the same queue
// again runs at once, so it cannot wait on itself.
const queueTails = new Map();
const insideQueue = new AsyncLocalStorage();

function runQueued(key, task) {
  if (insideQueue.getStore() === key) return task();
  const tail = queueTails.get(key) ?? Promise.resolve();
  const run = tail.then(() => insideQueue.run(key, task));
  queueTails.set(
    key,
    run.catch(() => {})
  );
  return run;
}

// Store calls that have not answered yet, each with when it began, and matches
// waiting in the queue, both per key for the whole process. A call given up on
// by its timeout can still land, so a lift and a takedown both ask before they
// call a path done.
const unsettledCalls = new Map();
const waitingMatches = new Map();

function bump(counts, key, by) {
  const next = (counts.get(key) ?? 0) + by;
  if (next > 0) counts.set(key, next);
  else counts.delete(key);
}

// Builds the decorator over an injected StorageBase, composing with the
// wrapped adapter rather than subclassing one: README traps 3 and 4 say why.
function defineScanningStorageAdapter(StorageBase, deps) {
  const { loadWrappedAdapterClass, GhostErrors } = deps;

  if (typeof loadWrappedAdapterClass !== 'function') {
    throw new Error('defineScanningStorageAdapter requires loadWrappedAdapterClass(name)');
  }
  if (
    !GhostErrors ||
    typeof GhostErrors.UnsupportedMediaTypeError !== 'function' ||
    typeof GhostErrors.MaintenanceError !== 'function'
  ) {
    throw new Error(
      'defineScanningStorageAdapter requires GhostErrors.UnsupportedMediaTypeError and GhostErrors.MaintenanceError'
    );
  }

  return class ScanningStorageAdapter extends StorageBase {
    #withholdPending = false;

    // Called by Ghost's adapter manager at boot, before any instance exists,
    // so a misconfigured adapter fails closed at startup rather than on the
    // first upload. Only checks what Ghost's own declarative config can
    // supply -- `policy` and `checks` are wiring the entry file injects at
    // construction time, never present in raw config, so the constructor
    // (not this static check) is where they are verified.
    static validate(config = {}) {
      const { wraps, quarantinePath } = config;
      if (typeof wraps !== 'string' || wraps.length === 0) {
        throw new Error('ScanningStorageAdapter requires config.wraps naming the adapter to wrap');
      }
      if (typeof quarantinePath !== 'string' || quarantinePath.length === 0) {
        throw new Error('ScanningStorageAdapter requires config.quarantinePath');
      }
    }

    constructor(config = {}) {
      super();
      ScanningStorageAdapter.validate(config);
      const { wraps, wrappedConfig, checks, policy, computeDigest } = config;
      // Set by the entry file when no verdict source exists. While it is
      // set every save() and saveRaw() is refused before anything is read,
      // hashed, sealed or written: nobody can vouch for the bytes, and a
      // refusal here must not be remembered as a verdict on them.
      this.refuseUploadsReason =
        typeof config.refuseUploadsReason === 'string' && config.refuseUploadsReason.length > 0
          ? config.refuseUploadsReason
          : null;
      // Set by the entry file from the tier. Only the boolean true accepts
      // video and audio, so a decorator built without the option, or with
      // any other value, refuses them. See tier-policy.md.
      // Set by the entry file only for `verdictSource: 'trusted-pictures'`: a
      // picture of an approved-list trial is stored without a verdict. Every
      // other check in #scanAndProceed still runs first. See
      // verdict-source.md#trusted-pictures.
      this.trustedPictures = config.trustedPictures === true;
      this.allowVideoAudio = config.allowVideoAudio === true;
      // Set by the entry file from the same tier. Only the boolean true
      // accepts a file that is not an image; see image-kind.md.
      this.allowNonImage = config.allowNonImage === true;
      this.logger = config.holdLogger || console;
      this.metrics =
        config.metrics && typeof config.metrics.recordRefusal === 'function'
          ? config.metrics
          : null;
      this.wrapsName = wraps;
      if (!policy || typeof policy.decide !== 'function') {
        throw new Error(
          'ScanningStorageAdapter requires config.policy implementing decide(verdict)'
        );
      }
      // The same function the blocking checks name bytes with: quarantine
      // files are filed under it, and a digest's refusal record is looked up
      // by it before any verdict is asked for.
      if (typeof computeDigest !== 'function') {
        throw new Error('ScanningStorageAdapter requires config.computeDigest(buffer)');
      }
      this.computeDigest = computeDigest;

      const WrappedClass = loadWrappedAdapterClass(wraps);
      this.wrapped = new WrappedClass(wrappedConfig);
      // content-type.md: without this an S3 object written by saveRaw is
      // stored as application/octet-stream. Silent if it stops working, so
      // the S3 tier says so at boot.
      if (!stampImageContentType(this.wrapped) && wraps === 'S3Storage') {
        this.logger.error(
          `ScanningStorageAdapter: CONTENT_TYPE_STAMP_UNAVAILABLE wraps=${wraps}: the wrapped adapter exposes no S3 client, so objects written by saveRaw are stored without an image content type`
        );
      }
      this.storagePath = this.wrapped.storagePath;
      this.imageTransform = config.imageTransform || null;
      // Ghost's content importer reads this to name imported files, so it must
      // match the wrapped adapter.
      this.staticFileURLPrefix = this.wrapped.staticFileURLPrefix;
      this.quarantinePath = config.quarantinePath;
      // Names this feature's objects in the quarantine directory every
      // feature shares: the copy ledger and a resumed hold are both keyed by
      // it. The wrapped adapter's storagePath is what differs between features.
      this.owner = `${wraps}:${this.storagePath ?? ''}`;
      this.wrappedConfig = wrappedConfig || {};
      if (this.#isBucketImages() && !this.imageTransform) {
        // Silent otherwise: the upload works and only the next icon save fails.
        this.logger.error(
          `${ICON_VARIANTS_UNAVAILABLE_LOG_PREFIX} wraps=${wraps}: no image transform is available, so the size variants Ghost asks the bucket for (the Publication Icon's) are never written`
        );
      }
      // Only the checks that may refuse ever run here: an advisory check
      // ships with blocking=false and is filtered out before it is ever
      // invoked by this adapter.
      this.checks = Array.isArray(checks) ? checks.filter((check) => check.blocking) : [];
      this.policy = config.policy;

      // Same-name replacement window: see delete() and save().
      this.overwriteWindowMs =
        Number(config.overwriteWindowMs) > 0 ? Number(config.overwriteWindowMs) : 60000;
      this.pendingOverwrites = new Map();
      // A directory tree (a theme) is screened one verdict call per file, each
      // up to the check's own timeout, inside one request. Both bounds are
      // incidental like that timeout: they only decline, never allow.
      this.treeMaxEntries =
        Number(config.treeMaxEntries) > 0
          ? Number(config.treeMaxEntries)
          : DEFAULT_TREE_MAX_ENTRIES;
      this.treeDeadlineMs =
        Number(config.treeDeadlineMs) > 0
          ? Number(config.treeDeadlineMs)
          : DEFAULT_TREE_DEADLINE_MS;
      this.writeTimeoutMs = resolveWriteTimeoutMs(config.writeTimeoutMs);
      this.storedNames = new Map();
      this.reservedNames = new Map();
      this.lapsedReservations = new Map();
      // A promise being worked out, so a concurrent ask for the same file
      // shares it instead of making a second one.
      this.namesInFlight = new Map();
      // Imported processed images awaiting their original, or the reverse.
      this.nameFamilies = new Map();
      // Bounds reservations and lapses together; only a test sets it.
      this.reservationMaxEntries =
        Number(config.reservationMaxEntries) > 0
          ? Number(config.reservationMaxEntries)
          : RESERVATION_MAX_ENTRIES;

      this.hold = new HoldRegistry({
        checks: this.checks,
        policy: this.policy,
        quarantinePath: this.quarantinePath,
        // Ghost never tells an adapter which feature it serves, and every
        // feature's decorator shares one quarantinePath. The wrapped
        // adapter's storagePath is what differs between features, on both
        // backends (a directory for the local adapters, the
        // staticFileURLPrefix for S3Storage), and it is where a promotion
        // lands -- so it is what a resumed hold must match.
        owner: this.owner,
        computeDigest,
        retryIntervalMs: config.holdRetryMs,
        maxRetryIntervalMs: config.holdMaxRetryMs,
        maxConsecutiveFailures: config.holdMaxFailures,
        maxHeldBytes: config.holdMaxBytes,
        maxHeldFiles: config.holdMaxFiles,
        writeTimeoutMs: config.writeTimeoutMs,
        orphanMinAgeMs: Number(config.holdOrphanMinAgeMs),
        orphanSweepIntervalMs: Number(config.holdOrphanSweepIntervalMs),
        logger: config.holdLogger,
      });
      // Restart-safety (load-bearing per the design): the quarantine directory is
      // the source of truth for every hold that outlived the previous
      // process -- a deploy (this repo's own CD queues one on every merge
      // to main), a crash, an OOM kill, a health-check restart. Resumed
      // synchronously, before this constructor returns, so no request can
      // be served in the gap.
      this.hold.resumeFromQuarantine((targetPath) => this.#buildHoldCallbacks(targetPath));
      if (this.metrics) {
        this.metrics.addHeldSource(() => this.hold.heldSummary());
        // Read from the lasting records each time the metrics are written.
        this.#count('setSealedItemsSource', () => listSealedItems(this.quarantinePath));
        this.#logSealedRecordsSkipped();
      }

      // A takedown that failed (the store was busy, or the site restarted) is
      // tried again here. The timer never keeps the process alive, and a pass
      // that throws is logged inside #scheduleWithholding, so the timer goes on.
      this.withholdRetryMs =
        Number(config.withholdRetryMs) > 0
          ? Number(config.withholdRetryMs)
          : DEFAULT_WITHHOLD_RETRY_MS;
      this.openWriteCeilingMs =
        Number(config.openWriteCeilingMs) > 0
          ? Number(config.openWriteCeilingMs)
          : DEFAULT_OPEN_WRITE_CEILING_MS;
      this.withholdTimer = setInterval(() => this.#scheduleWithholding(), this.withholdRetryMs);
      this.withholdTimer.unref();
      // Passes started since construction; read by the tests.
      this.withholdPasses = 0;
      // Before the first pass: a lift that stopped part way is reported, and
      // its family is left alone by every pass (see #reportStaleLifts).
      this.#serial(() => this.#reportStaleLifts()).catch((error) => {
        this.logger.error(STALE_LIFT_CHECK_FAILED_LOG_PREFIX, error);
      });
      this.#serial(() => this.#freezeUnfrozenRecords()).catch((error) => {
        this.logger.error(FREEZE_FAILED_LOG_PREFIX, error);
      });
      this.#scheduleWithholding();

      if (this.refuseUploadsReason) {
        if (this.metrics) {
          this.metrics.recordUnconfiguredInstance();
        }
        this.logger.error(
          `ScanningStorageAdapter: ${this.refuseUploadsReason} wraps=${wraps}: no verdict source is configured, so every upload on this feature is refused until one is`
        );
      }
    }

    // Closed by default: see the constructor. Reads, exists() and serve()
    // are untouched, so what is already stored keeps being served.
    #refuseIfNoVerdictSource() {
      if (!this.refuseUploadsReason) {
        return;
      }
      if (this.metrics) {
        this.metrics.recordRefusal('unconfigured');
      }
      this.logger.error(
        `ScanningStorageAdapter: UPLOAD_REFUSED_${this.refuseUploadsReason} wraps=${this.wrapsName}`
      );
      throw buildScannerUnconfiguredError(GhostErrors);
    }

    // The wrapped adapter must still implement saveRaw: Ghost's on-demand
    // resize middleware feature-detects it with a plain `typeof` check and
    // silently disables responsive images for every tenant if it is missing.
    async saveRaw(sent, targetPath) {
      this.#refuseIfNoVerdictSource();
      const buffer = this.#storedBytes(sent);
      // A copy of an upload that matched is not made, whatever asks for it: a
      // responsive derivative generated now would be a new copy of withheld
      // material.
      this.#refuseIfFrozen(targetPath);
      // Ghost's size middleware writes its resized copies here, under a
      // `/size/<dimensions>/` path. Only that caller is answered by a redirect
      // to the original; any other write is refused with a 415.
      const sizeRequest = /\/size\/[^/]+\//.test(targetPath);
      return this.#scanAndProceed(
        buffer,
        {
          hintPath: targetPath,
          name: path.posix.basename(targetPath),
          proceed: async (scanned) => {
            // Asked again: a match can freeze the path while the verdict is out.
            this.#refuseIfFrozen(targetPath);
            return this.#writeUpload(targetPath, buffer, scanned);
          },
          onHold: (digest) => this.#registerHold(digest, buffer, targetPath),
        },
        { sizeRequest }
      );
    }

    async save(file, targetDir) {
      this.#refuseIfNoVerdictSource();
      const sentBytes = await fs.readFile(file.path);
      const buffer = this.#storedBytes(sentBytes);
      if (this.#takePendingOverwrite(file && file.name, targetDir)) {
        // The caller removed this name a moment ago and is replacing it.
        // wrapped.save() would see a free name only on a backend that
        // really deleted, and would otherwise pick a new one, so the bytes
        // go to the same key as an ordinary, scanned, overwriting write.
        const targetPath = this.#overwriteKey(file.name, targetDir);
        // A path owed a takedown takes no new picture, as an ordinary save refuses.
        this.#refuseIfFrozen(targetPath);
        return this.#scanAndProceed(buffer, {
          hintPath: targetPath,
          name: file.name,
          proceed: async (scanned) => {
            this.#refuseIfFrozen(targetPath);
            const url = await this.#writeUpload(targetPath, buffer, scanned);
            await this.#writeIconVariants(buffer, targetPath);
            return url;
          },
          onHold: (digest) => this.#registerHold(digest, buffer, targetPath),
        });
      }
      // Ghost names an upload after its own filename, so members-only and
      // draft media would otherwise sit at a guessable URL. Named only once
      // the scan has allowed it, so a refusal leaves no name behind. A name
      // reserved by getUniqueFileName() is used as it was promised.
      const key = reservationKey(file, targetDir);
      // `fixed` is a name already promised; without one the name is fresh.
      const promised = () => {
        const reserved = takeReservation(
          this.reservedNames,
          key,
          Date.now(),
          this.lapsedReservations
        );
        if (reserved !== undefined) {
          return { fixed: reserved, remember: true };
        }
        // The promise ran out before this save (during the scan, or before it
        // began). Refused rather than stored under a fresh name: the importer
        // already wrote the promised path into its references, so a fresh name
        // would dangle them silently. Kept, so a retry is refused too, until
        // getUniqueFileName() promises this file a fresh name.
        if (this.lapsedReservations.has(key)) {
          throw buildNameLapsedError(GhostErrors, file.name);
        }
        if (takeOriginalOf(file, this.storedNames)) {
          return { fixed: file.name, remember: false };
        }
        return { fixed: undefined, remember: true };
      };
      try {
        return await this.#scanAndProceed(buffer, {
          name: file.name,
          proceed: async (scanned) => {
            const { fixed, remember } = promised();
            const name = fixed ?? withRandomName(file).name;
            // A promised name can belong to a family that matched meanwhile.
            if (fixed !== undefined && targetDir) {
              this.#refuseIfFrozen(this.#overwriteKey(name, targetDir));
            }
            // The wrapped adapter copies the file at file.path, so the bytes it
            // is given must be the stored bytes that were checked and recorded,
            // not the bytes as sent (metadata and any extra data included).
            if (!buffer.equals(sentBytes)) {
              await fs.writeFile(file.path, buffer);
            }
            const url = await this.wrapped.save({ ...file, name }, targetDir);
            if (remember) {
              rememberStoredName(this.storedNames, storedBasename(url, name));
            }
            const storedPath = this.#pathOfStoredUrl(url);
            if (scanned) this.#recordCopy(storedPath, buffer);
            if (this.#isFrozenPath(storedPath)) this.#scheduleWithholding();
            await this.#writeIconVariants(buffer, storedPath);
            return url;
          },
          onHold: (digest) => {
            const { fixed, remember } = promised();
            const targetPath = this.#computeHeldTargetPath(digest, file, targetDir, fixed);
            if (remember) {
              rememberStoredName(this.storedNames, path.posix.basename(targetPath));
            }
            return this.#registerHold(digest, buffer, targetPath);
          },
        });
      } catch (error) {
        this.reservedNames.delete(key);
        throw error;
      }
    }

    // Ghost's importer calls this for every file, rewrites its references to
    // the returned path, and later calls save() with the same file and
    // directory. The returned path carries the random component, and save()
    // stores at exactly it.
    async getUniqueFileName(file, targetDir) {
      const unique = (named) =>
        typeof super.getUniqueFileName === 'function'
          ? super.getUniqueFileName(named, targetDir)
          : path.join(targetDir || '', named.name);
      const usable = file && typeof file.name === 'string' && file.name.length > 0;
      // A refused upload will never be saved, so there is nothing to reserve.
      // Nor is there for a file with no temp path (Ghost's media inliner and
      // oEmbed thumbnails): they write with saveRaw() to the path returned, which
      // never takes a reservation, so one would only be kept for an hour and
      // hand a second file of that name a path that follows the first's.
      const hasTempPath = usable && typeof file.path === 'string' && file.path.length > 0;
      if (!hasTempPath || this.refuseUploadsReason) {
        return unique(usable ? withRandomName(file) : file);
      }
      const key = reservationKey(file, targetDir);
      const reserved = liveReservation(
        this.reservedNames,
        key,
        Date.now(),
        this.lapsedReservations
      );
      if (reserved !== undefined) {
        return unique({ ...file, name: reserved });
      }
      // Asked again before the first ask has finished: the same promise.
      const inFlight = this.namesInFlight.get(key);
      if (inFlight) {
        return inFlight;
      }
      const promise = (async () => {
        try {
          return await this.#promiseName(file, targetDir, key, unique);
        } finally {
          this.namesInFlight.delete(key);
        }
      })();
      this.namesInFlight.set(key, promise);
      return promise;
    }

    async #promiseName(file, targetDir, key, unique) {
      // A file that already lapsed swaps its lapse for the new promise, so it
      // adds nothing to the count and is let through even when the bound is hit.
      if (
        !this.lapsedReservations.has(key) &&
        this.reservedNames.size + this.lapsedReservations.size >= this.reservationMaxEntries
      ) {
        throw buildNamesFullError(GhostErrors);
      }
      const family = claimFamily(this.nameFamilies, file, targetDir, this.reservationMaxEntries);
      try {
        const result = await unique(
          family
            ? { ...file, name: nameWithComponent(file, family.component, family.isOriginal) }
            : withRandomName(file)
        );
        this.reservedNames.set(key, {
          name: path.basename(result),
          expiresAt: Date.now() + RESERVATION_WINDOW_MS,
        });
        // A fresh promise replaces any earlier lapse of the same file.
        this.lapsedReservations.delete(key);
        return result;
      } catch (error) {
        if (family) {
          family.release();
        }
        throw error;
      }
    }

    // For bytes Ghost writes as a directory tree outside save()/saveRaw()
    // (an extracted theme). Every regular file goes through the same
    // refusal-record lookup, checks and policy as an upload, and nothing is
    // written to the wrapped adapter. A tree cannot be held and served later,
    // so anything but a clean verdict for every file declines the tree.
    async screenTree(rootDir) {
      this.#refuseIfNoVerdictSource();
      if (typeof rootDir !== 'string' || rootDir.length === 0) {
        throw buildUncheckableError(GhostErrors);
      }
      const files = await listTreeFiles(rootDir, this.treeMaxEntries, () =>
        buildUncheckableError(GhostErrors)
      );
      const deadline = Date.now() + this.treeDeadlineMs;
      for (const filePath of files) {
        // Checked before each file, so a slow channel declines the tree
        // after at most one more verdict timeout rather than running on.
        if (Date.now() > deadline) {
          throw buildVerdictPendingError(GhostErrors);
        }
        const buffer = await fs.readFile(filePath);
        await this.#scanAndProceed(
          buffer,
          {
            proceed: async () => {},
            onHold: async () => {
              throw buildVerdictPendingError(GhostErrors);
            },
          },
          { isMediaUpload: false }
        );
      }
    }

    // Never reaches the wrapped adapter: the storage gateway refuses every
    // delete, and the one place Ghost deletes is replacing a same-name
    // thumbnail (delete, then save). The request is remembered for a short
    // window instead, and the next save() of that name overwrites the key.
    // The previous version of the object stays recoverable through bucket versioning.
    async delete(fileName, targetDir) {
      const now = Date.now();
      for (const [key, expiresAt] of this.pendingOverwrites) {
        if (expiresAt <= now) {
          this.pendingOverwrites.delete(key);
        }
      }
      const key = this.#overwriteKey(fileName, targetDir);
      this.pendingOverwrites.set(key, now + this.overwriteWindowMs);
    }

    // Nothing here is intercepted, on either backend: a currently-held
    // digest is never written to the wrapped adapter in the first place
    // (see #registerHold), so exists()/read()/serve() answering truthfully
    // IS the withholding -- there is no in-memory mask to keep in sync
    // with reality, and nothing for a process restart to lose. The design's
    // own words for the local backend: "held outside the served tree."
    exists(...args) {
      const [fileName, targetDir] = args;
      if (
        this.#isFrozenPath(
          targetDir ? path.posix.join(String(targetDir), String(fileName)) : fileName
        )
      ) {
        return false;
      }
      return this.wrapped.exists(...args);
    }

    read(...args) {
      const [options] = args;
      if (this.#isFrozenPath(options && typeof options === 'object' ? options.path : options)) {
        return Promise.reject(this.#notFoundError());
      }
      return this.wrapped.read(...args);
    }

    urlToPath(...args) {
      return this.wrapped.urlToPath(...args);
    }

    serve(...args) {
      const inner = this.wrapped.serve(...args);
      if (typeof inner !== 'function') return inner;
      // A frozen path answers 404 whether or not the wrapped adapter still
      // holds the bytes, so a copy a freeze could not remove is still not
      // served through Ghost.
      return (req, res, next) => {
        if (req && this.#isFrozenPath(req.path)) {
          res.statusCode = 404;
          res.end();
          return undefined;
        }
        return inner(req, res, next);
      };
    }

    // What a match does once it is made (policy.md). The refusal record is
    // already sealed by tier; this is the part that reaches the copies of the
    // same upload that were stored before the verdict arrived. Never throws
    // past the refusal that called it: a failure here is logged and counted,
    // and the upload is refused all the same.
    // `evidence` is the matched bytes and their verdict, where the caller has them.
    async #actOnMatch(digest, hintPath, evidence) {
      let record;
      try {
        // A lift that ended since the match was sealed removed a freeze's record.
        // The match still stands, so the freeze goes on and seals again.
        record = readRefusal(this.quarantinePath, digest) ?? {
          tier: 'one',
          action: 'freeze',
          classification: evidence?.verdict.classification ?? null,
          matchType: evidence?.verdict.matchType,
        };
        this.#count('recordMatch', record.tier);
        this.logger.error(
          `${MATCH_LOG_PREFIX} tier=${record.tier} action=${record.action ?? 'seal'} wraps=${this.wrapsName} digest=${digest}`
        );
        // The families are marked frozen on disk before the queue is joined, so
        // a restart while a slow pass is ahead does not lose the takedown, and
        // a lift waiting in the queue sees that this match came first.
        const keys = this.#freezeNow(record, digest, hintPath).map((k) => this.#scoped(k));
        for (const key of keys) bump(waitingMatches, key, 1);
        return await this.#serial(async () => {
          try {
            // No lift runs beside this, so the record stays from here on.
            await this.#sealMatchAgain(digest, evidence);
            const standing = readRefusal(this.quarantinePath, digest) ?? record;
            return await this.#freezeCopies(standing, digest, hintPath);
          } finally {
            for (const key of keys) bump(waitingMatches, key, -1);
          }
        });
      } catch (error) {
        this.logger.error(`${FREEZE_FAILED_LOG_PREFIX} digest=${digest}`, error);
        this.#count('recordFreezeIncomplete');
        return null;
      }
    }

    // The matched bytes have a record again when a lift removed it: without one
    // the orphan sweep would delete them. A failure does not stop the freeze.
    async #sealMatchAgain(digest, evidence) {
      if (evidence === undefined || readRefusal(this.quarantinePath, digest) !== null) return;
      try {
        await sealRefusal(
          this.quarantinePath,
          digest,
          evidence.buffer,
          evidence.verdict,
          this.computeDigest
        );
      } catch (error) {
        this.logger.error(`${FREEZE_FAILED_LOG_PREFIX} digest=${digest}`, error);
        this.#count('recordFreezeIncomplete');
      }
    }

    // Applies a verdict that arrives for bytes already stored (a re-scan that
    // lists a hash that was clean, or a verdict injected by a test): seals or
    // freezes the digest under the same record an upload's refusal writes, then
    // freezes every copy of the family. Returns what it did, or null when the
    // policy does not call the verdict a match or nothing stored has or had the
    // digest.
    async applyVerdict(digest, verdict) {
      if (this.policy.decide(verdict) !== 'refuse') return null;
      const candidates = familiesToFreeze(this.quarantinePath, this.owner, { digest }).flatMap(
        ({ ledger }) => ledger.copies.filter((c) => c.digest === digest)
      );
      // The seal takes the bytes of the first copy that can be read. A copy that
      // is gone is skipped here, and the freeze counts it as incomplete when it
      // reaches it, so one missing copy does not stop the others. Only when none
      // can be read does the verdict's own read error stand.
      let copy;
      let buffer;
      let lastError;
      for (const candidate of candidates) {
        let bytes;
        try {
          bytes = await this.#bytesOfCopy(candidate);
        } catch (error) {
          // Taken down but not yet marked: the sealed bytes stand for it.
          if (isNotFound(error)) {
            bytes = await this.#quarantinedCopyBytes(candidate).catch(() => undefined);
          }
          if (bytes === undefined) {
            lastError = error;
            continue;
          }
        }
        // Other bytes than the ledger names are never sealed under its digest.
        if (this.computeDigest(bytes) !== digest) {
          lastError = new Error('the stored bytes are not the digest the copy ledger names');
          continue;
        }
        buffer = bytes;
        copy = candidate;
        break;
      }
      if (!copy) {
        if (lastError !== undefined) throw lastError;
        return this.#applyToSuperseded(digest, verdict);
      }
      await sealRefusal(this.quarantinePath, digest, buffer, verdict, this.computeDigest);
      return this.#actOnMatch(digest, copy.path, { buffer, verdict });
    }

    // The matched picture's path was written again before the verdict arrived,
    // so there are no bytes to seal. Its sizes can still show it: the record is
    // made and the family is covered, each copy sealed under its own digest.
    // The missing seal is said and counted.
    async #applyToSuperseded(digest, verdict) {
      const had = familiesToFreeze(this.quarantinePath, this.owner, { digest }).some(({ ledger }) =>
        ledger.copies.some((c) => supersededBy(c, digest))
      );
      if (!had) return null;
      await recordRefusal(this.quarantinePath, digest, verdict);
      this.logger.error(
        `${FREEZE_INCOMPLETE_LOG_PREFIX} digest=${digest} step=superseded-unsealed`
      );
      this.#count('recordFreezeIncomplete');
      return this.#actOnMatch(digest, undefined);
    }

    // The stored copies a re-check should ask about next, oldest answer first
    // (see listCopiesToRecheck in quarantine.js).
    copiesToRecheck() {
      return listCopiesToRecheck(this.quarantinePath, this.owner);
    }

    // Asks the verdict source again about one stored copy, as an upload is
    // asked: the same checks, the same policy. Answers:
    //   'clean'      no match; the copy's askedAt is set, so it goes to the back;
    //   'match'      applyVerdict has withheld the copy's family;
    //   'no-answer'  the source gave no answer, or it could not be acted on;
    //   'unreadable' the bytes cannot be read, or no longer name the digest.
    // 'no-answer' and 'unreadable' change nothing, so the copy stays at the
    // front of the queue, and never count as clean. Never throws.
    async recheckCopy(copy) {
      const storedPath = copy && typeof copy.path === 'string' ? copy.path : '';
      const digest = copy && typeof copy.digest === 'string' ? copy.digest : '';
      if (storedPath === '' || digest === '') return 'unreadable';
      try {
        let buffer;
        try {
          buffer = await this.#bytesOfCopy({ path: storedPath, digest });
        } catch {
          // Deleted meanwhile, or the backend refused the read.
          return 'unreadable';
        }
        if (this.computeDigest(buffer) !== digest) return 'unreadable';
        const sealed = readRefusal(this.quarantinePath, digest);
        if (sealed) {
          await this.#matchBytes(digest, buffer, sealed);
          return 'match';
        }
        const { decision, verdict } = await evaluate(this.checks, this.policy, buffer);
        if (decision === 'allow') {
          const asked = markCopyAsked(
            this.quarantinePath,
            this.owner,
            this.storagePath,
            storedPath,
            new Date().toISOString()
          );
          return asked ? 'clean' : this.#noAnswer(storedPath);
        }
        if (decision === 'refuse') {
          await this.#matchBytes(digest, buffer, verdict);
          return 'match';
        }
        // 'hold' is no answer; 'flag' has no behaviour here, so it is none either.
        return 'no-answer';
      } catch (error) {
        this.logger.error(`${RECHECK_FAILED_LOG_PREFIX} wraps=${this.wrapsName}`, error);
        return 'no-answer';
      }
    }

    // A match found by a re-check. The record is written first, from the bytes
    // in hand, so it exists whatever has happened to the copies since. Then the
    // digest's copies are frozen with no path hint: a hint would seal and freeze
    // whatever now sits at the path, which may be a different picture. A copy
    // that is gone is counted as incomplete, and the others are still withheld.
    async #matchBytes(digest, buffer, verdict) {
      await sealRefusal(this.quarantinePath, digest, buffer, verdict, this.computeDigest);
      await this.#actOnMatch(digest, undefined, { buffer, verdict });
    }

    #noAnswer(storedPath) {
      this.logger.error(`${RECHECK_FAILED_LOG_PREFIX} wraps=${this.wrapsName} path=${storedPath}`);
      return 'no-answer';
    }

    // Undoes a tier-one freeze from the digest alone: every copy the freeze
    // took out of the served location is written back from quarantine, the
    // family answers present again, and the records go. A tier-two seal is
    // never lifted, nor is a freeze with a seal anywhere in its family; those
    // answer 'sealed' and change nothing. Returns 'lifted', 'not-refused',
    // 'sealed', or 'incomplete' when a copy's bytes could not be put back (the
    // freeze then stays in place).
    liftFreeze(digest) {
      return this.#serial(() => this.#liftFreeze(digest));
    }

    // Marks each family as being lifted on disk first, so a pass leaves it
    // alone from then on. Then every copy whose path is missing or holds the
    // blank is written back from quarantine, withheld or not; then every path
    // is read back and must hold its own bytes. Only then is the freeze cleared
    // and the records removed. Otherwise the answer is 'incomplete': every
    // record and every quarantined byte stays, the lifting mark comes off, and
    // no copy counts as withheld, so a pass takes down whatever is served. A
    // match that arrives meanwhile, or a removal not yet answered, is also
    // 'incomplete'.
    async #liftFreeze(digest) {
      const record = readRefusal(this.quarantinePath, digest);
      if (record === null) return 'not-refused';
      const found = familiesToFreeze(this.quarantinePath, this.owner, { digest });
      if (found.some(({ ledger }) => ledger.frozen?.tier === TIER_TWO)) return 'sealed';
      const copies = found.flatMap(({ ledger }) => ledger.copies);
      const digests = [...new Set([digest, ...copies.flatMap(digestsOfCopy)])];
      for (const d of digests) {
        const r = readRefusal(this.quarantinePath, d);
        if (r !== null && r.tier !== 'one') return 'sealed';
      }
      const keys = [...digests, ...found.map(({ file }) => file)].map((k) => this.#scoped(k));
      const overtaken = () => keys.some((key) => waitingMatches.has(key));
      if (overtaken() || copies.some((c) => this.#isUnsettled('removal', c.path))) {
        this.logger.error(
          `${LIFT_INCOMPLETE_LOG_PREFIX} digest=${digest}`,
          new Error('a match is waiting, or a removal has not answered yet')
        );
        return 'incomplete';
      }
      const families = [];
      for (const { file } of found) {
        const marked = markFamilyLifting(file, true);
        if (marked !== null) families.push({ file, copies: marked.copies });
      }
      const stillStands = () => {
        if (overtaken() || !families.every(({ file }) => isLifting(file))) {
          throw new Error('a match arrived while the lift ran');
        }
      };
      try {
        for (const { file, copies: owed } of families) {
          for (const copy of owed) await this.#restoreCopy(file, copy, stillStands);
        }
        for (const family of families) {
          for (const copy of family.copies) await this.#expectOwnBytes(copy);
        }
        stillStands();
        // An upload of these bytes under another name can have frozen that name
        // while the lift ran. Its record must not go without its freeze.
        const lifted = new Set(families.map(({ file }) => file));
        const missed = digests.some((d) =>
          familiesToFreeze(this.quarantinePath, this.owner, { digest: d }).some(
            ({ file, ledger }) => ledger.frozen && !lifted.has(file)
          )
        );
        if (missed) throw new Error('another name of these bytes was frozen while the lift ran');
      } catch (error) {
        this.logger.error(`${LIFT_INCOMPLETE_LOG_PREFIX} digest=${digest}`, error);
        for (const family of families) {
          markFamilyLifting(family.file, false);
          markCopiesServed(
            family.file,
            family.copies.map((c) => c.path)
          );
        }
        return 'incomplete';
      }
      // The entry stops naming a kept picture below, so its record goes first.
      for (const kept of copies.flatMap((c) => c.kept ?? [])) {
        if (kept !== digest) liftFreeze(this.quarantinePath, kept);
      }
      for (const family of families) {
        unfreezeFamily(
          family.file,
          family.copies.map((c) => c.path)
        );
      }
      // The named digest goes last: a lift cut short here can be asked again.
      for (const d of [...digests].reverse()) liftFreeze(this.quarantinePath, d);
      return 'lifted';
    }

    // Writes a copy's own bytes back to its path when the path is missing or
    // holds the blank. Those bytes must be whole in quarantine; a path that
    // holds other bytes is left for #expectOwnBytes to refuse.
    // A missing copy of a frozen family can only come from a withholding that died before its
    // ledger mark: the store never removes a picture at Ghost's request, so it is written back.
    async #restoreCopy(file, copy, stillStands) {
      const state = await this.#storedStateOf(copy);
      if (state.kind === 'bytes') return;
      const bytes = await this.#quarantinedCopyBytes(copy);
      stillStands();
      await this.#tracked('restore', copy.path, async () => {
        try {
          await this.wrapped.saveRaw(bytes, copy.path);
        } finally {
          // However late this answers, the copy may now be served: its entry is
          // opened again, so a pass looks at the path.
          markCopiesServed(file, [copy.path]);
        }
      });
    }

    // Throws unless the copy's path now holds exactly its own bytes.
    async #expectOwnBytes(copy) {
      const state = await this.#storedStateOf(copy);
      if (state.kind !== 'bytes' || this.computeDigest(state.bytes) !== copy.digest) {
        throw new Error(`path ${copy.path} does not hold its own bytes after the lift`);
      }
    }

    // A store call that changes a path, under the write timeout, and counted
    // as unsettled until the store itself answers.
    #tracked(kind, storedPath, call) {
      return withWriteTimeout(this.#watched(kind, storedPath, call), this.writeTimeoutMs);
    }

    // Counts a store call as unsettled until the store itself answers. `bytes`
    // is what an upload writes, so a takedown can keep it whatever the store says.
    #watched(kind, storedPath, call, bytes) {
      const key = this.#scoped(`${kind}\0${storedPath}`);
      const operation = Promise.resolve(call());
      const open = { startedAt: Date.now(), expiryLogged: false, bytes };
      const calls = unsettledCalls.get(key) ?? new Set();
      unsettledCalls.set(key, calls.add(open));
      const settled = () => {
        calls.delete(open);
        if (calls.size === 0) unsettledCalls.delete(key);
      };
      operation.then(settled, settled);
      return operation;
    }

    // An upload's write and its ledger entry, unsettled as one: a takedown of
    // the path waits for both. No timeout of its own, because the entry must be
    // made however late the store answers; the callers bound the request.
    #writeUpload(targetPath, buffer, scanned) {
      const write = async () => {
        let url;
        try {
          url = await this.wrapped.saveRaw(buffer, targetPath);
        } catch (error) {
          await this.#recordIfLanded(targetPath, buffer);
          throw error;
        }
        // An unchecked file has no entry, unless its path froze while it was
        // written: then it is kept and covered like any other copy.
        if (scanned || this.#isFrozenPath(targetPath)) this.#recordCopy(targetPath, buffer);
        return url;
      };
      const stored = this.#watched('upload', this.#relativePath(targetPath), write, buffer);
      // Once the write counts as answered, a frozen path is taken down at once:
      // a pass that ran before then left the copy alone.
      const takeDown = () => {
        if (this.#isFrozenPath(targetPath)) this.#scheduleWithholding();
      };
      stored.then(takeDown, takeDown);
      return stored;
    }

    // A write answered with an error can still have landed. On a frozen path
    // the entry must name what is there, or the takedown never finishes; and
    // bytes refused meanwhile must have an entry, or nothing takes them down.
    async #recordIfLanded(targetPath, buffer) {
      const refused = readRefusal(this.quarantinePath, this.computeDigest(buffer)) !== null;
      if (!refused && !this.#isFrozenPath(targetPath)) return;
      try {
        const state = await this.#storedStateOf({ path: targetPath });
        if (state.kind === 'bytes' && state.bytes.equals(buffer)) {
          this.#recordCopy(targetPath, buffer);
        }
      } catch (error) {
        this.logger.error(
          `${COPY_LEDGER_FAILED_LOG_PREFIX} wraps=${this.wrapsName} step=read`,
          error
        );
      }
    }

    // A stored path without its leading slash or the storage root, so two
    // spellings of one path are one.
    #relativePath(storedPath) {
      const root = String(this.storagePath ?? '').replace(/^\/+|\/+$/g, '');
      const relative = String(storedPath).replace(/^\/+/, '');
      return root !== '' && relative.startsWith(`${root}/`)
        ? relative.slice(root.length + 1)
        : relative;
    }

    // The pictures of the uploads to a path that the store has not answered.
    #openUploadsOf(storedPath) {
      const calls = unsettledCalls.get(this.#scoped(`upload\0${this.#relativePath(storedPath)}`));
      return calls === undefined ? [] : [...calls].map((open) => open.bytes);
    }

    #isUnsettled(kind, storedPath) {
      return unsettledCalls.has(this.#scoped(`${kind}\0${storedPath}`));
    }

    // Whether an open write of this kind still holds the takedown of a path:
    // only until the oldest of them reaches the ceiling, which is logged once.
    #writeHoldsTakedown(kind, keyPath, storedPath) {
      const calls = unsettledCalls.get(this.#scoped(`${kind}\0${keyPath}`));
      if (calls === undefined) return false;
      // A Set keeps the order the calls began in.
      const [oldest] = calls;
      if (Date.now() - oldest.startedAt < this.openWriteCeilingMs) return true;
      if (!oldest.expiryLogged) {
        oldest.expiryLogged = true;
        this.logger.error(
          `${FREEZE_INCOMPLETE_LOG_PREFIX} path=${storedPath} step=unsettled-expired`
        );
      }
      return false;
    }

    // The part of a freeze that needs no queue: each family is marked frozen.
    // Answers what the match touches, for a lift to look for.
    #freezeNow(record, digest, hintPath) {
      const keys = [digest];
      for (const { file } of this.#familiesOfMatch(digest, hintPath)) {
        keys.push(file);
        try {
          this.#freezeOne(file, record, digest);
        } catch (error) {
          // The queued freeze tries this family again.
          this.logger.error(`${FREEZE_FAILED_LOG_PREFIX} digest=${digest}`, error);
        }
      }
      return keys;
    }

    #familiesOfMatch(digest, hintPath) {
      const family =
        typeof hintPath === 'string' ? familyKeyOf(hintPath, this.storagePath) : undefined;
      return familiesToFreeze(this.quarantinePath, this.owner, { digest, family });
    }

    // The copies of one match take the matched file's item number, read from
    // its record already in hand. Without one, each copy claims its own.
    #freezeOne(file, record, digest) {
      const frozen = freezeFamily(file, {
        tier: record.tier,
        classification: record.classification,
        matchType: record.matchType,
        item: record.item,
      });
      if (frozen?.liftEnded) {
        this.logger.error(`${STALE_LIFT_LOG_PREFIX} digest=${digest}`);
      }
      return frozen;
    }

    // Reaches every copy: the family of every stored path that has this
    // digest, and the family of the path the matching upload was headed for.
    // The family is marked frozen first, so everything answers absent at once;
    // then each copy is read back, kept under its own digest at the same tier,
    // and removed. A copy that cannot be read is not removed (the bytes are the
    // only record); one the backend refuses to remove is counted, loudly.
    async #freezeCopies(record, digest, hintPath) {
      const found = this.#familiesOfMatch(digest, hintPath);
      const summary = { families: found.length, copies: 0, withheld: 0, incomplete: 0 };
      const item = Number.isInteger(record.item) && record.item >= 1 ? record.item : undefined;
      for (const { file } of found) {
        const frozen = this.#freezeOne(file, record, digest);
        if (frozen === null) continue;
        const withheld = [];
        for (const copy of frozen.copies) {
          summary.copies += 1;
          const done = await this.#withholdCopy(copy, record, item);
          if (done === null) this.#countIncomplete(summary);
          else withheld.push(done);
        }
        // Only the entries this freeze withheld change; an upload that entered
        // the family while the copies were being withheld keeps its entry.
        // What was written meanwhile is taken down now, not at the next timer.
        if (this.#closeEntries(file, withheld, summary)) this.#scheduleWithholding();
      }
      return summary;
    }

    #countIncomplete(summary) {
      summary.incomplete += 1;
      this.#count('recordFreezeIncomplete');
    }

    // Marks the copies withheld. One whose path was written while it was being
    // taken down stays open: it is said, and counted as incomplete. True when
    // there is one.
    #closeEntries(file, copies, summary) {
      const reopened = markCopiesWithheld(file, copies);
      summary.withheld += copies.length - reopened.length;
      for (const copy of reopened) {
        this.logger.error(
          `${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=reopened`,
          new Error('the path was written while its copy was being taken down')
        );
        this.#countIncomplete(summary);
      }
      return reopened.length > 0;
    }

    // Withholds one copy of a family. The copy's bytes must be the bytes its
    // ledger digest names; they are sealed, and the sealed file must read back
    // whole, before anything is deleted or blanked. A copy already gone, or
    // already holding the blank, whose bytes are whole in quarantine is
    // finished here with no write. Answers the entry it dealt with when the copy
    // is withheld (taken out, or covered by the blank picture), else null. Never
    // throws.
    async #withholdCopy(copy, record, item) {
      const down = await this.#takeDownCopy(copy, record, item);
      // A lift's write that has not answered can still put the copy back, so
      // the takedown stays owed until it does.
      if (down !== null && this.#writeHoldsTakedown('restore', copy.path, copy.path)) {
        this.logger.error(
          `${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=unsettled`,
          new Error('a write back to this path has not answered yet')
        );
        return null;
      }
      return down;
    }

    async #takeDownCopy(entry, record, item) {
      let copy = entry;
      // A write still open can land after the copy is read, and the removal
      // would then hit a picture nobody kept. A later pass reads what landed.
      if (this.#writeHoldsTakedown('upload', this.#relativePath(copy.path), copy.path)) {
        this.logger.error(
          `${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=unsettled`,
          new Error('a write to this path has not answered yet')
        );
        return null;
      }
      // Uploads still open here are past the ceiling and may land at any moment
      // from now on. No new one starts: the path is frozen.
      const openUploads = this.#openUploadsOf(copy.path);
      let state;
      let landedUnjudged = false;
      try {
        state = copy.withheld ? { kind: 'withheld' } : await this.#storedStateOf(copy);
        if (state.kind === 'bytes' && openUploads.some((bytes) => bytes.equals(state.bytes))) {
          // It landed, whether or not the store ever says so.
          landedUnjudged = this.computeDigest(state.bytes) !== copy.digest;
          copy = this.#entryOfLanded(copy, state.bytes);
        }
      } catch (error) {
        this.logger.error(`${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=keep`, error);
        return null;
      }
      if (state.kind === 'bytes' && this.computeDigest(state.bytes) !== copy.digest) {
        this.logger.error(
          `${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=check`,
          new Error('the stored bytes are not the digest the copy ledger names')
        );
        return null;
      }
      try {
        const bytes = state.kind === 'bytes' ? state.bytes : await this.#quarantinedCopyBytes(copy);
        // Nothing judged these bytes, so beside a sealed family they are kept, not sealed.
        if (landedUnjudged && record.tier === TIER_TWO) {
          await this.#keepUnjudged(copy.path, copy.digest, bytes);
        } else {
          await this.#sealCopy(copy, record, item, bytes);
        }
        // The removal below may take out one of these instead of what was read.
        if (state.kind === 'bytes') {
          for (const open of openUploads) await this.#sealBeside(copy, record, item, open);
        }
      } catch (error) {
        this.logger.error(`${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=keep`, error);
        return null;
      }
      // Withheld already, or gone, or holding the blank: nothing to remove.
      if (state.kind !== 'bytes') return copy;
      try {
        this.#requireFrozen(copy.path);
      } catch (error) {
        this.logger.error(`${FREEZE_INCOMPLETE_LOG_PREFIX} path=${copy.path} step=unfrozen`, error);
        return null;
      }
      try {
        const { name, dir } = this.#deleteArgsOf(copy.path);
        await this.#tracked('removal', copy.path, () => this.wrapped.delete(name, dir));
      } catch {
        // A bucket behind the storage gateway refuses every delete: the copy
        // stays where it is, and the blank picture is written over it so the
        // path stops answering with the copy. Only that outcome is logged as
        // covered; a blank that also fails is logged by #writeBlank.
        const covered = await this.#writeBlank(copy.path);
        if (covered) {
          this.#note(
            `${FREEZE_COVERED_LOG_PREFIX} path=${copy.path} delete refused; blank written`
          );
        }
        return covered ? copy : null;
      }
      return copy;
    }

    // The entry of a copy whose path holds an open upload's bytes: the ledger
    // names them from now on, as if the store had answered.
    #entryOfLanded(copy, bytes) {
      if (this.computeDigest(bytes) === copy.digest) return copy;
      this.#recordCopy(copy.path, bytes);
      return entryOf(this.quarantinePath, this.owner, this.storagePath, copy.path) ?? copy;
    }

    // Seals an open upload's picture beside the copy whose path it may land on.
    async #sealBeside(copy, record, item, bytes) {
      const digest = this.computeDigest(bytes);
      if (digest === copy.digest) return;
      if (record.tier === TIER_TWO) {
        // Unjudged bytes beside a seal: kept under their digest, and the entry names them.
        await this.#keepUnjudged(copy.path, digest, bytes);
        keepWithCopy(this.quarantinePath, this.owner, this.storagePath, copy.path, digest);
        return;
      }
      keepWithCopy(this.quarantinePath, this.owner, this.storagePath, copy.path, digest);
      await this.#sealCopy({ ...copy, digest }, record, item, bytes);
    }

    // Writes unjudged bytes into quarantine under their digest, without a refusal
    // record, and reads them back whole. The ledger keeps them (see
    // digestsKeptByLedgers), so the orphan sweep leaves them.
    async #keepUnjudged(storedPath, digest, bytes) {
      await quarantineBytes(this.quarantinePath, digest, bytes);
      if (!(await quarantinedBytesMatch(this.quarantinePath, digest, this.computeDigest))) {
        throw new Error(`the kept copy at ${storedPath} does not read back whole`);
      }
    }

    // What is at a copy's path now: its bytes, the blank picture, or nothing.
    // Only a not-found answer is 'gone'; any other failure is thrown, so the
    // copy is counted rather than taken for gone.
    async #storedStateOf(copy) {
      let bytes;
      try {
        bytes = await withWriteTimeout(
          this.wrapped.read({ path: this.#readPathOf(copy.path) }),
          this.writeTimeoutMs
        );
      } catch (error) {
        if (isNotFound(error)) return { kind: 'gone' };
        throw error;
      }
      if (Buffer.isBuffer(bytes) && bytes.equals(blankPicture())) return { kind: 'blank' };
      return { kind: 'bytes', bytes };
    }

    // The copy's bytes as quarantine holds them, only when they are whole under
    // the ledger digest. Throws otherwise.
    async #quarantinedCopyBytes(copy) {
      const held = await fs.readFile(path.join(this.quarantinePath, copy.digest));
      if (this.computeDigest(held) !== copy.digest) {
        throw new Error('the quarantined bytes are not the digest the copy ledger names');
      }
      return held;
    }

    // Seals the copy's bytes under the copy's own digest, at the tier of the
    // family's match, then reads the sealed file back whole. Throws when it
    // does not read back.
    async #sealCopy(copy, record, item, bytes) {
      await sealRefusal(
        this.quarantinePath,
        copy.digest,
        bytes,
        { classification: record.classification, matchType: record.matchType, source: 'family' },
        this.computeDigest,
        { item, tierOverride: record.tier }
      );
      if (!(await quarantinedBytesMatch(this.quarantinePath, copy.digest, this.computeDigest))) {
        throw new Error('the sealed copy does not read back whole');
      }
    }

    // Looks at the ledger on disk once more, just before a copy is removed or
    // covered: the family must still be frozen and not being lifted. Throws
    // otherwise, and on a ledger that cannot be read.
    #requireFrozen(storedPath) {
      const state = freezeStateOf(this.quarantinePath, this.owner, this.storagePath, storedPath);
      if (state === null || !state.frozen || state.lifting) {
        throw new Error('the family is not frozen, or is being lifted');
      }
    }

    // The copy could not be removed, so its path is given the blank picture,
    // which is not a copy and is not sealed or ledgered. True only when that
    // write worked; the caller then counts the copy as withheld. A failure is
    // logged here, once, with its own error.
    async #writeBlank(storedPath) {
      try {
        this.#requireFrozen(storedPath);
        await this.#tracked('removal', storedPath, () =>
          this.wrapped.saveRaw(blankPicture(), storedPath)
        );
        return true;
      } catch (error) {
        this.logger.error(`${BLANK_FAILED_LOG_PREFIX} path=${storedPath}`, error);
        return false;
      }
    }

    // A note that is not an error where the logger has no info level.
    #note(message) {
      (this.logger.info ?? this.logger.error).call(this.logger, message);
    }

    // A copy a freeze already withheld is read back from quarantine, where it
    // is kept; any other from the wrapped adapter, where it is still served.
    async #bytesOfCopy(copy) {
      if (copy.withheld) return fs.readFile(path.join(this.quarantinePath, copy.digest));
      const bytes = await this.wrapped.read({ path: this.#readPathOf(copy.path) });
      if (!Buffer.isBuffer(bytes) || !bytes.equals(blankPicture())) return bytes;
      // The path answers with the blank picture, which a takedown wrote after
      // the copy was sealed. The copy's own bytes are in quarantine under its
      // digest; the blank is never read as the copy.
      return fs.readFile(path.join(this.quarantinePath, copy.digest));
    }

    // Runs freezes, passes and lifts of this folder and owner through the one
    // queue for the process (see runQueued).
    #serial(task) {
      return runQueued(this.#scoped(''), task);
    }

    // A name for something of this quarantine folder and owner.
    #scoped(name) {
      return `${path.resolve(this.quarantinePath)}\0${this.owner}\0${name}`;
    }

    // Starts a pass unless one is already queued or running, so passes never
    // overlap and never stack up behind a slow store. A failed pass is logged;
    // the timer goes on.
    #scheduleWithholding() {
      if (this.#withholdPending) return;
      this.#withholdPending = true;
      // Nobody awaits the pass, so it always takes a turn of its own. Asked for
      // inside a turn, it would else run beside whatever is next in the queue.
      insideQueue
        .exit(() => this.#serial(() => this.#withholdOpenFamilies()))
        .catch((error) => {
          this.logger.error(`${WITHHOLD_PASS_FAILED_LOG_PREFIX} wraps=${this.wrapsName}`, error);
        })
        .finally(() => {
          this.#withholdPending = false;
        });
    }

    // Start-up, queued ahead of the first pass, so no lift of this process is
    // running. A family still marked as being lifted is a lift that stopped
    // part way: it is logged once and counted as incomplete. Its copies are
    // not put back here; a person runs the lift again.
    #reportStaleLifts() {
      for (const { ledger } of liftingFamilies(this.quarantinePath, this.owner)) {
        // The digest to run the lift for again: one that still has a record.
        const refused = ledger.copies.find(
          (c) => readRefusal(this.quarantinePath, c.digest) !== null
        );
        this.logger.error(
          `${STALE_LIFT_LOG_PREFIX} copies=${ledger.copies.length} digest=${refused?.digest ?? 'unknown'}`
        );
        this.#count('recordFreezeIncomplete');
      }
    }

    // Start-up only, queued ahead of the first pass. A match whose record is on
    // disk but whose families were never marked frozen (the process stopped
    // between the two) has those families frozen now, so the pass takes their
    // copies down. A family being lifted is left to the stale-lift report.
    #freezeUnfrozenRecords() {
      for (const { digest, record } of refusedRecordsOf(this.quarantinePath)) {
        for (const { file, ledger } of familiesToFreeze(this.quarantinePath, this.owner, {
          digest,
        })) {
          if (ledger.frozen || ledger.lifting) continue;
          this.logger.error(`${FREEZE_FAILED_LOG_PREFIX} digest=${digest} step=reconcile`);
          this.#freezeOne(file, record, digest);
        }
      }
    }

    // Withholds every copy of a frozen family that is still served. Each copy
    // goes through #withholdCopy, the same seal-then-remove as a freeze, and
    // is marked withheld as soon as it is down, so a pass that stops part way
    // does not repeat it. A family lifted since it was listed is left alone.
    async #withholdOpenFamilies() {
      this.withholdPasses += 1;
      const summary = { families: 0, withheld: 0, incomplete: 0 };
      for (const { file, ledger } of openFrozenFamilies(this.quarantinePath, this.owner)) {
        summary.families += 1;
        for (const copy of ledger.copies.filter((c) => !c.withheld)) {
          if (!stillFrozen(file)) break;
          const record = this.#recordOfOpenCopy(ledger);
          const item = Number.isInteger(record.item) && record.item >= 1 ? record.item : undefined;
          const done = await this.#withholdCopy(copy, record, item);
          if (done === null) this.#countIncomplete(summary);
          else this.#closeEntries(file, [done], summary);
        }
      }
      return summary;
    }

    // The record an open copy is sealed under: the family's own match, with its
    // tier, match type and item. A ledger an older release wrote has the tier
    // and no match type, and keeps that tier. Only a ledger with no tier at all
    // is sealed at tier two, because nothing says it was a freeze.
    #recordOfOpenCopy(ledger) {
      const frozen = ledger.frozen;
      return {
        classification: frozen.classification ?? null,
        matchType: frozen.matchType ?? undefined,
        tier: frozen.tier ?? TIER_TWO,
        item: Number.isInteger(frozen.item) ? frozen.item : undefined,
      };
    }

    // A path under an absolute storage root is read relative to it (Ghost's
    // local adapter joins the two); any other path is read as it was stored.
    #readPathOf(storedPath) {
      const root = this.storagePath;
      if (typeof root === 'string' && path.isAbsolute(root) && storedPath.startsWith(`${root}/`)) {
        return storedPath.slice(root.length + 1);
      }
      return storedPath;
    }

    // Ghost's local adapter deletes `path.join(targetDir, fileName)`, so a
    // path stored relative to an absolute root is made absolute first.
    #deleteArgsOf(storedPath) {
      const name = path.posix.basename(storedPath);
      const dir = path.posix.dirname(storedPath);
      const root = this.storagePath;
      if (typeof root === 'string' && path.isAbsolute(root) && !path.isAbsolute(storedPath)) {
        return { name, dir: path.posix.join(root, dir) };
      }
      return { name, dir };
    }

    // A metric a test double may not implement, and one that is not wired.
    #count(method, ...args) {
      if (typeof this.metrics?.[method] === 'function') this.metrics[method](...args);
    }

    // Start-up only: one line when the first listing cannot read some sealed
    // records. The count and the error code only: no file name, no digest.
    // Never throws out of the constructor.
    #logSealedRecordsSkipped() {
      try {
        const { skipped } = listSealedItems(this.quarantinePath);
        if (skipped > 0) {
          this.logger.error(
            `ScanningStorageAdapter: ${skipped} sealed record(s) could not be read for metrics wraps=${this.wrapsName}`
          );
        }
      } catch (error) {
        this.logger.error(
          `ScanningStorageAdapter: could not list sealed items wraps=${this.wrapsName} code=${error?.code ?? 'none'}`
        );
      }
    }

    #recordCopy(storedPath, buffer) {
      try {
        if (typeof storedPath !== 'string' || storedPath === '') {
          throw new Error('the stored path is unknown');
        }
        const digest = this.computeDigest(buffer);
        const family = recordCopy(
          this.quarantinePath,
          this.owner,
          this.storagePath,
          storedPath,
          digest
        );
        // Asked after the entry is on disk. A match made while these bytes were
        // being written either finds the entry, or has its record here.
        const refused = readRefusal(this.quarantinePath, digest);
        if (refused !== null) this.#freezeFamilyOf(family, refused, digest);
      } catch (error) {
        // The object is already stored; failing the upload now would not
        // undo it. A copy missing from the ledger is one a freeze cannot
        // reach, so it is said aloud.
        this.logger.error(`${COPY_LEDGER_FAILED_LOG_PREFIX} wraps=${this.wrapsName}`, error);
      }
    }

    // Bytes refused on this site were stored under another name: that name's
    // family is frozen too. The caller's write starts the pass that takes it down.
    #freezeFamilyOf(family, record, digest) {
      for (const { file } of familiesToFreeze(this.quarantinePath, this.owner, { family })) {
        this.#freezeOne(file, record, digest);
      }
    }

    // The freeze of the family a stored path belongs to, or null. An
    // unreadable ledger answers frozen: it is where a freeze would be.
    #frozenOf(storedPath) {
      if (typeof storedPath !== 'string' || storedPath === '') return null;
      try {
        return frozenOf(this.quarantinePath, this.owner, this.storagePath, storedPath);
      } catch (error) {
        this.logger.error(
          `${COPY_LEDGER_FAILED_LOG_PREFIX} wraps=${this.wrapsName} step=read`,
          error
        );
        return { tier: 'two', classification: null };
      }
    }

    #isFrozenPath(storedPath) {
      return this.#frozenOf(storedPath) !== null;
    }

    #refuseIfFrozen(targetPath) {
      const frozen = this.#frozenOf(targetPath);
      if (frozen === null) return;
      if (this.metrics) {
        this.metrics.recordRefusal('sealed');
      }
      throw buildRefusalError(
        GhostErrors,
        { classification: frozen.classification ?? 'csam' },
        AUDIENCE.TENANT_STAFF
      );
    }

    #notFoundError() {
      if (typeof GhostErrors.NotFoundError === 'function') {
        return new GhostErrors.NotFoundError({ message: 'Could not find image.' });
      }
      return Object.assign(new Error('Could not find image.'), { code: 'ENOENT' });
    }

    #overwriteKey(fileName, targetDir) {
      const name = String(fileName);
      const joined = targetDir ? path.posix.join(String(targetDir), name) : name;
      return joined.replace(/^\/+/, '');
    }

    // One-shot: consumed by the save it announced, or dropped once stale.
    #takePendingOverwrite(fileName, targetDir) {
      if (typeof fileName !== 'string' || fileName.length === 0) {
        return false;
      }
      const key = this.#overwriteKey(fileName, targetDir);
      const expiresAt = this.pendingOverwrites.get(key);
      if (expiresAt === undefined) {
        return false;
      }
      this.pendingOverwrites.delete(key);
      return expiresAt > Date.now();
    }

    // Video and audio have no automated check, so what they are decides
    // their fate before any hashing, record lookup, check, quarantine write
    // or hold. Decided from the bytes alone, whichever feature or entry point
    // carried them. A tier that accepts them stores them unchecked: nothing
    // here records a verdict or says they were scanned (see tier-policy.md).
    #decideVideoAudio(family, proceed) {
      if (this.allowVideoAudio) {
        // Stored unchecked: no verdict will ever name it, so it is not in the
        // copy ledger either.
        return this.#proceedWithWriteTimeout(proceed, false);
      }
      if (this.metrics) {
        this.metrics.recordRefusal('video-audio');
      }
      this.logger.error(
        `ScanningStorageAdapter: UPLOAD_REFUSED_VIDEO_AUDIO wraps=${this.wrapsName} family=${family}`
      );
      throw buildVideoAudioRefusedError(GhostErrors);
    }

    // A file that is not a picture the image check can decode is declined on a
    // tier that takes only images, before anything is hashed, looked up,
    // quarantined, held or written. A tier that accepts it stores it unchecked,
    // as video and audio are stored (tier-policy.md), unless it is a picture
    // kind the check cannot read, which every tier refuses (image-kind.md).
    #decideNonImage(proceed, buffer, name) {
      if (this.allowNonImage && !isUnreadPicture(buffer, name)) {
        return this.#proceedWithWriteTimeout(proceed, false);
      }
      if (this.metrics) {
        this.metrics.recordRefusal('not-image');
      }
      this.logger.error(`ScanningStorageAdapter: UPLOAD_REFUSED_NOT_IMAGE wraps=${this.wrapsName}`);
      throw buildNotImageRefusedError(GhostErrors);
    }

    // Declined with a 415, on every tier: nothing is sealed, held or written.
    #refuseCannotJudge(sizeRequest) {
      if (this.metrics) {
        this.metrics.recordRefusal('cannot-judge');
      }
      this.logger.error(
        `ScanningStorageAdapter: UPLOAD_REFUSED_CANNOT_JUDGE wraps=${this.wrapsName}`
      );
      if (sizeRequest) throw buildResizeDeclinedError(GhostErrors);
      throw buildCannotJudgeRefusedError(GhostErrors);
    }

    async #proceedWithWriteTimeout(proceed, scanned = true) {
      try {
        return await withWriteTimeout(proceed(scanned), this.writeTimeoutMs);
      } catch (err) {
        if (isWriteTimeoutError(err)) {
          this.logger.error(REQUEST_WRITE_TIMEOUT_LOG_PREFIX, err);
        }
        throw err;
      }
    }

    // `isMediaUpload` is false only for a theme tree, whose files are served
    // as theme assets and are not uploads to a media feature.
    async #scanAndProceed(
      buffer,
      { proceed, onHold, hintPath, name },
      { isMediaUpload = true, sizeRequest = false } = {}
    ) {
      const videoAudioFamily = isMediaUpload ? detectVideoAudioFamily(buffer) : null;
      if (videoAudioFamily !== null && namesPictureBrand(buffer)) {
        // It says it is a picture and also holds a video or sound track, or
        // cannot be read to its end. A reader may show the picture, so no tier
        // stores it unchecked, and the check cannot judge it whole.
        return this.#refuseCannotJudge(sizeRequest);
      }
      if (videoAudioFamily !== null) {
        return this.#decideVideoAudio(videoAudioFamily, proceed);
      }
      if (isMediaUpload && !isRecognisedImage(buffer)) {
        return this.#decideNonImage(proceed, buffer, name);
      }
      // A digest any feature has refused stays refused here too, whatever a
      // verdict would say now: positive verdicts never expire.
      const digest = this.computeDigest(buffer);
      const sealed = readRefusal(this.quarantinePath, digest);
      if (sealed) {
        await sealRefusal(this.quarantinePath, digest, buffer, sealed, this.computeDigest);
        if (this.metrics) {
          this.metrics.recordRefusal('sealed');
        }
        throw buildRefusalError(GhostErrors, sealed, AUDIENCE.TENANT_STAFF);
      }

      // A picture on a trusted-pictures instance is stored unchecked, as
      // video and audio are on a tier that takes them. A theme tree is not an
      // upload and keeps the verdict path.
      // The size and pixel limits still apply: an over-limit picture is
      // declined like one the check cannot judge (workspace#6248).
      if (this.trustedPictures && isMediaUpload) {
        if (await pictureExceedsLimits(buffer)) {
          return this.#refuseCannotJudge(sizeRequest);
        }
        return this.#proceedWithWriteTimeout(proceed, false);
      }

      const { decision, verdict } = await evaluate(this.checks, this.policy, buffer);

      if (decision === 'allow') {
        // Another feature may have sealed this digest while the verdict was
        // in flight.
        const sealedSince = readRefusal(this.quarantinePath, digest);
        if (sealedSince) {
          await sealRefusal(this.quarantinePath, digest, buffer, sealedSince, this.computeDigest);
          if (this.metrics) {
            this.metrics.recordRefusal('sealed');
          }
          throw buildRefusalError(GhostErrors, sealedSince, AUDIENCE.TENANT_STAFF);
        }
        return this.#proceedWithWriteTimeout(proceed);
      }

      if (decision === 'refuse') {
        await sealRefusal(
          this.quarantinePath,
          verdict.evidence,
          buffer,
          verdict,
          this.computeDigest
        );
        if (this.metrics) {
          this.metrics.recordRefusal('verdict');
        }
        await this.#actOnMatch(verdict.evidence, hintPath, { buffer, verdict });
        throw buildRefusalError(GhostErrors, verdict, AUDIENCE.TENANT_STAFF);
      }

      if (decision === 'hold') {
        // A media upload the check cannot judge whole is declined now, not
        // held: nothing is sealed, quarantined or written. A theme tree keeps
        // the hold it has always had.
        if (verdict.cannotJudge && isMediaUpload) {
          return this.#refuseCannotJudge(sizeRequest);
        }
        // Accept the upload and hold the bytes until a verdict
        // arrives. `verdict.evidence` is the digest checks.js already
        // computed -- reusing it rather than re-hashing.
        return onHold(verdict.evidence);
      }

      // 'flag' is named by the seam (Policy.decide's return type) but has
      // no behaviour here: the advisory/flag route is out of scope for this
      // decorator. Failing loudly here is deliberate -- this decorator
      // never guesses a behaviour for an outcome it was told not to
      // implement.
      throw new Error(HOLD_OR_FLAG_NOT_IMPLEMENTED.replace('%s', decision));
    }

    // True where Ghost core builds absolute bucket URLs for images: an
    // object-storage adapter serving the images feature. The local adapters
    // serve /content/images/size/... through Ghost's own middleware, and the
    // other features are never resized.
    #isBucketImages() {
      return (
        Boolean(this.wrappedConfig && this.wrappedConfig.bucket) &&
        typeof this.storagePath === 'string' &&
        path.posix.basename(this.storagePath) === 'images'
      );
    }

    #writesIconVariants() {
      return this.#isBucketImages() && Boolean(this.imageTransform);
    }

    // The path under the adapter's storage root that the wrapped adapter
    // stored a URL at, or null when it cannot say.
    #pathOfStoredUrl(url) {
      if (typeof this.wrapped.urlToPath !== 'function') {
        return null;
      }
      try {
        return this.wrapped.urlToPath(url);
      } catch (error) {
        return null;
      }
    }

    // Writes the size variants Ghost core asks the bucket for, after the
    // image itself is stored. The variants go through this decorator's own
    // saveRaw, so they are scanned like every other byte served from the
    // bucket. Best effort: the upload has already succeeded, and the same
    // variant is still made on demand when the request does reach Ghost.
    async #writeIconVariants(buffer, storedPath) {
      if (!this.#writesIconVariants() || typeof storedPath !== 'string') {
        return;
      }
      const storageRoot = `${this.storagePath.replace(/^\/+|\/+$/g, '')}/`;
      let relative = storedPath.replace(/^\/+/, '');
      if (relative.startsWith(storageRoot)) {
        relative = relative.slice(storageRoot.length);
      }
      // A variant is never itself resized, and the _o original is never
      // asked for at a size.
      if (relative === '' || relative.startsWith('size/') || ORIGINAL_NAME_PATTERN.test(relative)) {
        return;
      }
      const ext = path.posix.extname(relative).toLowerCase();
      try {
        for (const format of iconVariantFormats(ext, this.imageTransform)) {
          const resized = await this.imageTransform.resizeFromBuffer(buffer, {
            withoutEnlargement: ext !== '.svg',
            ...ICON_SIZE,
            format,
            timeout: ICON_RESIZE_TIMEOUT_SECONDS,
          });
          const variantDir = format
            ? `size/${ICON_SIZE_DIR}/format/${format}`
            : `size/${ICON_SIZE_DIR}`;
          await this.saveRaw(resized, `${variantDir}/${relative}`);
        }
      } catch (error) {
        this.logger.error(`${ICON_VARIANT_FAILED_LOG_PREFIX} path=${relative}`, error);
      }
    }

    // Never writes to the wrapped adapter until a clean verdict promotes
    // it -- identical on both backends now. On object storage that is the
    // only way "unserved" can mean anything (the CDN reads the bucket
    // directly, bypassing this adapter entirely); on local disk it is also
    // what the design specifies, and it has a second benefit the old
    // write-then-mask shape didn't: nothing here depends on in-memory
    // state a restart could lose.
    async #registerHold(digest, buffer, targetPath) {
      const url = this.#urlForTargetPath(targetPath);
      try {
        await this.hold.hold(digest, buffer, {
          targetPath,
          ...this.#buildHoldCallbacks(targetPath),
        });
      } catch (err) {
        if (err instanceof HoldCapacityError) {
          this.logger.error(
            `ScanningStorageAdapter: UPLOAD_REFUSED_HOLD_FULL wraps=${this.wrapsName}`
          );
          throw buildHoldFullError(GhostErrors);
        }
        throw err;
      }
      return url;
    }

    // The bytes that are stored for an upload: a picture has its metadata
    // removed, and a picture with bytes after its end is refused before anything
    // is hashed, quarantined or written. Video and audio, and anything not a
    // picture, come back as sent: their own paths decide them.
    #storedBytes(sent) {
      if (detectVideoAudioFamily(sent) !== null) return sent;
      const stored = storedPictureBytes(sent);
      if (stored.refused) {
        if (this.metrics) {
          this.metrics.recordRefusal('not-image');
        }
        this.logger.error(`ScanningStorageAdapter: UPLOAD_REFUSED_PICTURE wraps=${this.wrapsName}`);
        throw buildPictureRefusedError(GhostErrors);
      }
      return stored.bytes;
    }

    // Shared by a fresh hold and a resumed one (HoldRegistry.resumeFromQuarantine)
    // so promotion behaves identically regardless of which process instance
    // observes the clean verdict. A refusal after a hold needs no cleanup
    // here: nothing was ever written to undo.
    #buildHoldCallbacks(targetPath) {
      let reported = false;
      return {
        onAllow: async (heldBuffer) => {
          // A held upload whose path is now frozen is not written and never
          // takes the path's ledger entry. It stays held, not failed, so a
          // lift lets it through.
          if (this.#isFrozenPath(targetPath)) {
            if (!reported) {
              this.logger.error(`${HELD_PATH_FROZEN_LOG_PREFIX} path=${targetPath}`);
              reported = true;
            }
            return HOLD_STILL_PENDING;
          }
          await this.#writeUpload(targetPath, heldBuffer, true);
          await this.#writeIconVariants(heldBuffer, targetPath);
          return undefined;
        },
        // Nothing was written for a hold, so there is nothing of its own to
        // undo; but a sibling copy of the same upload may already be served.
        onRefuse: async (digest, evidence) => {
          if (typeof digest === 'string') await this.#actOnMatch(digest, targetPath, evidence);
        },
      };
    }

    // The wrapped adapter is never asked to write until promotion, so this
    // decorator must pick the eventual target itself. Naming it by digest
    // rather than through the wrapped adapter's own getUniqueFileName
    // avoids a real hazard that would otherwise exist here: two different
    // held uploads sharing an original filename would both compute as free
    // (nothing has been written to wrapped storage for either yet) and
    // collide on promotion. The digest is known to anyone holding the same
    // bytes, so the random component is what keeps the key unguessable.
    #computeHeldTargetPath(digest, file, targetDir, fixedName) {
      const dir = targetDir || this.#defaultTargetDir();
      const ext = path.extname((file && file.name) || '');
      // A name already promised (an original's, or one an importer reserved)
      // is kept, so the lookup or reference that was written finds it.
      const name = fixedName ?? `${digest}-${randomNameComponent()}${ext}`;
      return path.join(dir, name).split(path.sep).join('/');
    }

    // Ghost's own StorageBase provides getTargetDir on every real adapter;
    // a test double may not, in which case every held object simply lands
    // at the storage root rather than under a date folder -- cosmetic in a
    // test, and never reached in production.
    #defaultTargetDir() {
      if (typeof this.wrapped.getTargetDir === 'function') {
        return this.wrapped.getTargetDir(this.wrapped.storagePath);
      }
      return '';
    }

    // Builds the URL a promoted write to `targetPath` will resolve to, from
    // the same wrappedConfig the real adapter itself was constructed with.
    // A bucket config (cdnUrl/endpoint/bucket -- the S3Storage shape) means
    // an absolute, CDN-hosted URL; anything else is a local, site-relative
    // one. Incidental to how any one object-storage adapter is configured,
    // not to the design.
    #urlForTargetPath(targetPath) {
      const normalized = targetPath.split(path.sep).join('/');
      const { cdnUrl, endpoint, bucket, tenantPrefix } = this.wrappedConfig;
      if (bucket) {
        const base = cdnUrl || (endpoint ? `${endpoint.replace(/\/$/, '')}/${bucket}` : null);
        if (!base) {
          throw new Error(
            'ScanningStorageAdapter: an object-storage hold needs wrappedConfig.cdnUrl, or .endpoint and .bucket, to build a URL'
          );
        }
        // Ghost stores a tenant's keys under tenantPrefix when it is set, so
        // the served URL carries the same segment: <base>/<prefix>/<path>.
        const prefix =
          typeof tenantPrefix === 'string' ? tenantPrefix.replace(/^\/+|\/+$/g, '') : '';
        const key = prefix ? `${prefix}/${normalized}` : normalized;
        return `${base.replace(/\/$/, '')}/${key}`;
      }
      const feature =
        typeof this.wrapped.storagePath === 'string'
          ? path.basename(this.wrapped.storagePath)
          : 'images';
      return `/content/${feature}/${normalized}`;
    }
  };
}

module.exports = { defineScanningStorageAdapter };
