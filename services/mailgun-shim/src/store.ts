import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  min,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { hashApiKey, keyMatchesSync, verifyApiKey } from './crypto.js';
import { createLogger } from './log.js';
import { MAIL_CLASS_RANK } from './mailClass.js';
import { migrateStore } from './migrate.js';
import { isSafeRecipientAddress } from './recipientSafety.js';
import {
  events,
  queueBatches,
  queueRecipients,
  suppressionRemovals,
  suppressions,
  tenants,
} from './schema.js';

// The store's design, its schema history and its concurrency guarantees: store.md.

export type SuppressionType = 'bounces' | 'complaints' | 'unsubscribes';

export const SUPPRESSION_TYPES: readonly SuppressionType[] = [
  'bounces',
  'complaints',
  'unsubscribes',
];

export interface Tenant {
  domain: string;
  /**
   * The domain this tenant sends From, which need not equal `domain`, the
   * credential's lookup key. `null` must fail closed, never fall back to
   * `domain`. See store.md#sender-domain.
   */
  senderDomain: string | null;
  /**
   * The one From local part this credential may send as, lower-cased. `null`
   * means any local part at `senderDomain`. See store.md#sender-local-part.
   */
  senderLocalPart: string | null;
}

/** Why a registration was refused. See store.md#registration-refusals. */
export type RegistrationRefusal = 'key-bound-to-another-credential' | 'sender-address-claimed';

/**
 * Thrown, before anything is written, when a registration would let two
 * credentials act as one. `other` is the credential domain in the way: an
 * operator-visible label, never a key.
 */
export class TenantRegistrationRefused extends Error {
  constructor(
    readonly reason: RegistrationRefusal,
    readonly other: string
  ) {
    super(
      reason === 'key-bound-to-another-credential'
        ? `That key is already bound to ${other}; every credential needs its own key.`
        : `The sender address is already claimed by ${other}; one address belongs to one credential.`
    );
    this.name = 'TenantRegistrationRefused';
  }
}

export interface StoredEvent {
  id: string;
  domain: string;
  type: string;
  severity: string | null;
  recipient: string;
  emailId: string | null;
  providerMessageId: string | null;
  timestamp: number;
  errorCode: number | null;
  errorMessage: string | null;
}

export interface ListEventsOptions {
  limit: number;
  offset: number;
  eventTypes?: string[];
}

export interface ListEventsResult {
  events: StoredEvent[];
  nextOffset: number;
}

/** 'held' is a lease: drained but not yet acknowledged. See claimForDrain. */
export type QueueRecipientStatus =
  'pending' | 'held' | 'sent' | 'delivered' | 'failed' | 'suppressed';

/** The parts of a parsed Mailgun send request a queued recipient still needs at drain time. */
export interface QueueBatchPayload {
  from: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  recipientVariables: Record<string, Record<string, string>>;
  /** Set only by the SMTP front door. See smtpFrontDoor.md#the-smtp-mark. */
  smtp?: true;
}

export interface EnqueueBatchParams {
  batchId: string;
  domain: string;
  emailId: string | null;
  payload: QueueBatchPayload;
  recipients: string[];
  now: number;
}

/** What `purgeLease` removed. */
export interface PurgeLeaseResult {
  /** Unsent recipient rows deleted. */
  recipients: number;
  /** Batch rows deleted because nothing was left in them. */
  batches: number;
}

/** A lease id is a 26-character Crockford base32 ULID, the shape `render-core` issues. */
const LEASE_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Temporary failures in a row, for one address at one sending domain, that
 * suppress it. The design's proposal; see store.md#temporary-failures-in-a-row.
 */
export const REPEATED_TEMPORARY_FAILURE_LIMIT = 5;

/**
 * The longest a claimed row stays held before it is offered again, by mail
 * kind: 5 minutes for a single email (no email id), 15 minutes for a newsletter.
 */
export const SINGLE_HOLD_CAP_SECONDS = 5 * 60;
export const NEWSLETTER_HOLD_CAP_SECONDS = 15 * 60;

/**
 * The hold after the `drainCount`-th offer of a row: the caller's lease for the
 * first offer, then doubling with each offer (30 s, 60 s, 120 s with a 30 s lease),
 * never shorter than the lease and never longer than the kind's cap. A row a drainer
 * keeps refusing is offered less and less often, so it cannot hold back the rows
 * behind it. Pure.
 */
export function holdSecondsAfter(
  drainCount: number,
  leaseSeconds: number,
  emailId: string | null
): number {
  if (drainCount <= 1) {
    return leaseSeconds;
  }
  const cap =
    emailId === null || emailId === '' ? SINGLE_HOLD_CAP_SECONDS : NEWSLETTER_HOLD_CAP_SECONDS;
  return Math.max(leaseSeconds, Math.min(cap, leaseSeconds * 2 ** (drainCount - 1)));
}

const log = createLogger();

/**
 * The latest delivery to one address at one domain: the count reads it first.
 * Exported so the index test can explain the statement the store runs.
 */
export function latestDeliveryQuery(q: Db | Tx, domain: string, recipient: string) {
  return q
    .select({ at: max(events.timestamp) })
    .from(events)
    .where(
      and(eq(events.domain, domain), eq(events.recipient, recipient), eq(events.type, 'delivered'))
    );
}

/**
 * Distinct message keys of one address's temporary failures recorded after
 * `resetAt`, at most REPEATED_TEMPORARY_FAILURE_LIMIT, so the query stops there.
 * An event with neither a queue row nor an email id has no message identity
 * (written before queue_id existed, sign-in mail), so it is not counted.
 * Exported so the index test can explain the statement the store runs.
 */
export function temporaryFailureKeysQuery(
  q: Db | Tx,
  domain: string,
  recipient: string,
  resetAt: number
) {
  return q
    .selectDistinct({
      key: sql<string>`coalesce('q:' || ${events.queueId}, 'e:' || ${events.emailId})`,
    })
    .from(events)
    .where(
      and(
        eq(events.domain, domain),
        eq(events.recipient, recipient),
        eq(events.type, 'failed'),
        eq(events.severity, 'temporary'),
        or(isNotNull(events.queueId), isNotNull(events.emailId)),
        gt(events.timestamp, resetAt)
      )
    )
    .limit(REPEATED_TEMPORARY_FAILURE_LIMIT);
}

export function isLeaseId(value: string): boolean {
  return LEASE_ID_PATTERN.test(value);
}

function assertLeaseId(leaseId: string): void {
  if (!isLeaseId(leaseId)) {
    throw new TypeError(`Not a lease id: ${JSON.stringify(leaseId)}`);
  }
}

/** A recipient row handed to a drain caller — held, with a lease, until it acks or the lease lapses. */
export interface DrainedRecipient {
  /** Stable across re-offers: a crash-before-ack recipient comes back under this same id. */
  id: string;
  batchId: string;
  domain: string;
  emailId: string | null;
  payload: QueueBatchPayload;
  recipient: string;
  /** How many times this row has been drained, this time included. */
  drainCount: number;
}

/**
 * What an ack names: the id and the claim generation (`drainCount`) it was
 * handed at, since the id alone survives a re-offer. See store.md#acks-name-a-generation.
 */
export interface AckRequest {
  id: string;
  drainCount: number;
}

export interface AckDrainResult {
  /** ids that were 'held' and are now 'sent' — this call's own work. */
  acked: string[];
  /** ids already 'sent' before this call — a duplicate ack, not an error. */
  alreadyHandled: string[];
  /** ids not currently held at the named generation: unknown, stale, or superseded. */
  unknown: string[];
}

/**
 * What the drainer reports back about a message it has already acked, from
 * the receiving MTA's own outcome. 'delivered' means the receiving MTA
 * accepted it for the recipient; 'failed' carries a severity.
 */
export interface OutcomeRequest {
  id: string;
  drainCount: number;
  outcome: 'delivered' | 'failed';
  /** Required for 'failed'. Only 'permanent' ends the message and suppresses the address. */
  severity?: 'permanent' | 'temporary';
  code?: number;
  message?: string;
}

export interface RecordOutcomesResult {
  /** ids whose outcome this call recorded (a temporary failure is recorded as an event but leaves the row 'sent'). */
  recorded: string[];
  /** ids already carrying a final outcome: a duplicate report, not an error. */
  alreadyHandled: string[];
  /** ids not acked at the named generation: unknown, stale, superseded or not yet acked. */
  unknown: string[];
}

/**
 * What `registerTenantKeyed` did: wrote the row, found it already holding this
 * credential, or found a different one and left it.
 */
export type KeyedRegistration = 'written' | 'unchanged' | 'different';

export interface KeyedRegistrationInput {
  domain: string;
  apiKey: string;
  senderDomain: string;
  senderLocalPart: string | null;
  /** Omitted: the lease is not compared, and a write keeps the stored one. Given: it must match. */
  leaseId?: string;
  rotate: boolean;
}

/** How many times a keyed registration re-checks the rows when another write changes them meanwhile. */
const KEYED_REGISTRATION_ATTEMPTS = 5;

/**
 * Storage seam for tenant keys, delivery events, suppressions and the durable
 * send queue: one SQLite file, single-instance by design. See store.md.
 */
export interface ShimStore {
  /**
   * `senderDomain` is required, never defaulted from `domain`; `null` only
   * reproduces a row that predates the field. `senderLocalPart` binds the
   * credential to one From local part; omitted or `null` leaves any local part
   * at the sender domain. Throws `TenantRegistrationRefused` when the key is
   * already bound to a different credential, or when the registration would
   * newly overlap another credential's sender address.
   * `leaseId` is the demo lease the credential serves (a ULID): given, it
   * replaces the stored one (`null` clears it); omitted, a re-registration
   * leaves it as it was. See store.md#sender-domain, #sender-local-part,
   * #registration-refusals and #the-lease-a-batch-belongs-to.
   */
  registerTenant(
    domain: string,
    apiKey: string,
    senderDomain: string | null,
    senderLocalPart?: string | null,
    leaseId?: string | null
  ): void;
  /**
   * The `register --key-stdin` path. Without `rotate`, a row that already holds this key,
   * sender domain, sender local part and (when given) lease is left alone and reports
   * `unchanged`; any other existing row reports `different` and is not touched. With `rotate`,
   * or for a new row, it writes like `registerTenant`. Every slow hash runs before the write
   * lock; the transaction only compares what was found (store.md#keyed-registration).
   * `beforeWrite`, when given, runs after the reads and before the transaction; tests use it
   * to change a row in between.
   */
  registerTenantKeyed(input: KeyedRegistrationInput, beforeWrite?: () => void): KeyedRegistration;
  /** Resolves null for an unknown domain and for a wrong key alike: both are the same 401. */
  verifyTenant(domain: string, apiKey: string): Promise<Tenant | null>;
  tenantExists(domain: string): boolean;
  /** Every tenant with its sender domain, sorted by domain; `null` exactly when unset. */
  listTenants(): Array<{
    domain: string;
    senderDomain: string | null;
    senderLocalPart: string | null;
  }>;
  /**
   * Sets a tenant's sender domain without rotating its key; false if the domain is unregistered.
   * Throws `TenantRegistrationRefused` when the move would newly overlap another credential's address.
   */
  setSenderDomain(domain: string, senderDomain: string): boolean;
  /**
   * Binds a tenant to one From local part without rotating its key; false if
   * the domain is unregistered. Throws `TenantRegistrationRefused` when
   * another credential already claims that address.
   */
  setSenderLocalPart(domain: string, senderLocalPart: string): boolean;
  /**
   * Deletes exactly the one credential row and nothing else: its events,
   * suppressions and queued mail stay. False if the domain is unregistered.
   * See store.md#removing-a-credential.
   */
  removeTenant(domain: string): boolean;
  /** The lease a credential serves, `null` when it serves none or is unregistered. */
  tenantLease(domain: string): string | null;
  /**
   * Binds a credential to the lease it now serves without rotating its key;
   * false if the domain is unregistered. Every batch enqueued afterwards is
   * stamped with it. See store.md#the-lease-a-batch-belongs-to.
   */
  setTenantLease(domain: string, leaseId: string): boolean;
  /**
   * Deletes the unsent (pending or held) recipients of every batch stamped
   * with exactly `leaseId`, then each such batch left with no recipient.
   * Another lease's batches, and the same credential's batches under a later
   * lease, are not touched; sent, failed and suppressed rows stay as the
   * record of what happened. See store.md#purging-a-lease.
   */
  purgeLease(leaseId: string): PurgeLeaseResult;

  recordEvent(event: Omit<StoredEvent, 'id'>): void;
  listEvents(domain: string, options: ListEventsOptions): ListEventsResult;

  addSuppression(domain: string, type: SuppressionType, email: string): void;
  /**
   * Deletes the suppression. For 'bounces' it also records `now` (seconds, the
   * events' clock) as the address's removal time, which the temporary-failure
   * count stops at. See store.md#temporary-failures-in-a-row.
   */
  removeSuppression(domain: string, type: SuppressionType, email: string, now?: number): void;
  isSuppressed(domain: string, type: SuppressionType, email: string): boolean;

  /** Inserts the batch row and every recipient row (each given its own stable drain id) in one transaction. */
  enqueueBatch(params: EnqueueBatchParams): void;

  /**
   * Atomically claims up to `limit` recipients: pending rows, and held rows
   * whose lease lapsed, login mail (no email id) before bulk, then oldest batch first. Suppressed and unsafe rows are
   * resolved in place and still count toward `limit`; the first `false` from
   * `canSend` ends the claim. See store.md#claiming-for-drain.
   */
  claimForDrain(
    now: number,
    leaseSeconds: number,
    limit: number,
    canSend?: () => boolean
  ): DrainedRecipient[];

  /**
   * Moves each id held at the named generation to 'sent'. Never records a
   * "delivered" event: an ack means the drainer took responsibility, not
   * that anyone received it. See store.md#acks-name-a-generation.
   */
  ackDrain(acks: AckRequest[], now: number): AckDrainResult;

  /**
   * Records the receiving MTA's outcome for messages already acked ('sent').
   * Only this method ever records a 'delivered' event; an ack never does.
   * A permanent failure ends the row 'failed' and suppresses the address as a
   * bounce; a temporary one is recorded as an event only. See
   * store.md#outcomes-come-back-after-the-ack.
   */
  recordOutcomes(outcomes: OutcomeRequest[], now: number): RecordOutcomesResult;

  /**
   * Seconds since the oldest pending or held recipient was enqueued, or null.
   * Held counts, so a drainer that polls but never acks still shows here.
   */
  oldestUndrainedAgeSeconds(now: number): number | null;

  /** Total rows not yet resolved to a terminal state (sent/failed/suppressed) — pending plus held. */
  countUndrainedRecipients(): number;

  /** Returns the number of batches deleted. The events table is untouched. */
  cleanupCompletedBatches(olderThan: number): number;
  /**
   * Deletes events whose timestamp is strictly before olderThan, and returns
   * how many it deleted. Suppressions are not events and are never touched.
   */
  pruneEvents(olderThan: number): number;
  /** Throws if the underlying connection can't run a trivial query. */
  ping(): void;

  close(): void;
}

type Db = BetterSQLite3Database;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const TERMINAL_STATUSES: QueueRecipientStatus[] = ['sent', 'delivered', 'failed', 'suppressed'];
const UNDRAINED_STATUSES: QueueRecipientStatus[] = ['pending', 'held'];
/** A recipient in one of these for a newsletter is not queued again for it. */
const REPLAY_REFUSING_STATUSES: QueueRecipientStatus[] = ['pending', 'held', 'sent', 'delivered'];

// The type is compile-time only, and a typo'd string stored under a real
// column would never match a lookup rather than fail loudly.
function assertSuppressionType(type: SuppressionType): void {
  if (!(SUPPRESSION_TYPES as readonly string[]).includes(type)) {
    throw new TypeError(`Unknown suppression type: ${String(type)}`);
  }
}

/** The address a credential may send as: its sender domain and, when bound, its one local part. */
interface SenderClaim {
  senderDomain: string | null;
  senderLocalPart: string | null;
}

/**
 * Domains and local parts are compared lower-cased, so one address cannot be
 * claimed twice by differing in case. A local part that is empty or holds
 * whitespace or `@` is a caller error, never stored.
 */
function normaliseClaim(senderDomain: string | null, senderLocalPart: string | null): SenderClaim {
  if (senderLocalPart !== null && !/^[^\s@]+$/.test(senderLocalPart)) {
    throw new TypeError(`Not a From local part: ${JSON.stringify(senderLocalPart)}`);
  }
  return {
    senderDomain: senderDomain === null ? null : senderDomain.toLowerCase(),
    senderLocalPart: senderLocalPart === null ? null : senderLocalPart.toLowerCase(),
  };
}

/**
 * Two credentials overlap when they could send as the same address: the same
 * sender domain, and either side unrestricted or the same local part. A row
 * with no sender domain claims nothing (it is refused at send time).
 */
function claimsOverlap(a: SenderClaim, b: SenderClaim): boolean {
  if (a.senderDomain === null || b.senderDomain === null) return false;
  if (a.senderDomain !== b.senderDomain) return false;
  return (
    a.senderLocalPart === null ||
    b.senderLocalPart === null ||
    a.senderLocalPart === b.senderLocalPart
  );
}

/** Exported so the non-WAL branch, unreachable through a real file, can be tested directly. */
export function assertWalEnabled(filename: string, journalMode: string | undefined): void {
  if (filename === ':memory:') {
    return;
  }
  if (journalMode !== 'wal') {
    throw new Error(
      `Failed to enable WAL journal mode for ${filename} (got "${String(journalMode)}")`
    );
  }
}

/**
 * Opens (creating if absent) the store's SQLite file and migrates it to the
 * current schema. See store.md#opening-the-file.
 */
export function createSqliteStore(filename = ':memory:'): ShimStore {
  // The busy timeout is set at open, before the WAL switch below can contend.
  const client = new Database(filename, { timeout: 5000 });
  const journalMode = client.pragma('journal_mode = WAL', { simple: true }) as string | undefined;
  try {
    assertWalEnabled(filename, journalMode);
    migrateStore(client);
  } catch (err) {
    client.close();
    throw err;
  }
  const db = drizzle(client);

  function isSuppressedIn(q: Db | Tx, domain: string, type: string, email: string): boolean {
    return (
      q
        .select({ email: suppressions.email })
        .from(suppressions)
        .where(
          and(
            eq(suppressions.domain, domain),
            eq(suppressions.type, type),
            eq(suppressions.email, email)
          )
        )
        .get() !== undefined
    );
  }

  function insertEvent(q: Db | Tx, event: Omit<StoredEvent, 'id'> & { queueId?: string }): void {
    q.insert(events)
      .values({ id: randomUUID(), queueId: null, ...event })
      .run();
  }

  /**
   * Temporary failures in a row for one address at one sending domain. The run
   * ends at the later of the last delivery and the last removal, as the store
   * recorded them: only events recorded strictly after that time count. A report
   * carries no time of its own, so `timestamp` is the store's `now` for it. A
   * message is its queue row (`queue_id`), else its email id, else the event.
   * A permanent failure neither counts nor ends the run.
   * See store.md#temporary-failures-in-a-row.
   */
  function temporaryFailuresInARow(q: Db | Tx, domain: string, recipient: string): number {
    const removal = q
      .select({ removedAt: suppressionRemovals.removedAt })
      .from(suppressionRemovals)
      .where(
        and(eq(suppressionRemovals.domain, domain), eq(suppressionRemovals.recipient, recipient))
      )
      .get();
    const delivery = latestDeliveryQuery(q, domain, recipient).get();
    const resetAt = Math.max(
      removal?.removedAt ?? Number.NEGATIVE_INFINITY,
      delivery?.at ?? Number.NEGATIVE_INFINITY
    );
    return temporaryFailureKeysQuery(q, domain, recipient, resetAt).all().length;
  }

  /**
   * Writes the same 'bounces' suppression a permanent failure writes. Returns
   * false, and changes nothing, when one is already there. The caller logs once
   * the transaction has committed.
   */
  function suppressAfterTemporaryFailures(tx: Tx, domain: string, recipient: string): boolean {
    const written = tx
      .insert(suppressions)
      .values({ domain, type: 'bounces', email: recipient })
      .onConflictDoNothing()
      .run();
    return written.changes === 1;
  }

  function maybeCompleteBatch(tx: Tx, batchId: string, now: number): void {
    const outstanding = tx
      .select({ c: count() })
      .from(queueRecipients)
      .where(
        and(
          eq(queueRecipients.batchId, batchId),
          notInArray(queueRecipients.status, TERMINAL_STATUSES)
        )
      )
      .get();
    if (outstanding?.c === 0) {
      tx.update(queueBatches)
        .set({ completedAt: now })
        .where(and(eq(queueBatches.batchId, batchId), isNull(queueBatches.completedAt)))
        .run();
    }
  }

  /**
   * The credential domain, other than `domain`, whose stored hash `apiKey`
   * matches. A row whose hash is already in `checked` was hashed against this
   * key by an earlier call and is skipped; every row looked at is added, so a
   * second call hashes only rows that are new or rotated since the first.
   */
  function otherHolderOf(
    q: Db | Tx,
    domain: string,
    apiKey: string,
    checked: Map<string, string>
  ): string | undefined {
    for (const other of q.select().from(tenants).all()) {
      if (other.domain === domain || checked.get(other.domain) === other.apiKeyHash) continue;
      if (keyMatchesSync(apiKey, { salt: other.apiKeySalt, hash: other.apiKeyHash })) {
        return other.domain;
      }
      checked.set(other.domain, other.apiKeyHash);
    }
    return undefined;
  }

  /**
   * Refuses a claim that overlaps another credential's where the credential's
   * previous claim did not. Narrowing a legacy row, or rotating it unchanged,
   * therefore always passes: no registration ever creates an overlap.
   */
  function assertNoNewOverlap(q: Db | Tx, domain: string, next: SenderClaim): void {
    const rows = q.select().from(tenants).all();
    const previous = rows.find((row) => row.domain === domain);
    for (const other of rows) {
      if (other.domain === domain) continue;
      const theirs = normaliseClaim(other.senderDomain, other.senderLocalPart);
      const alreadyOverlapped =
        previous !== undefined &&
        claimsOverlap(normaliseClaim(previous.senderDomain, previous.senderLocalPart), theirs);
      if (claimsOverlap(next, theirs) && !alreadyOverlapped) {
        throw new TenantRegistrationRefused('sender-address-claimed', other.domain);
      }
    }
  }

  return {
    registerTenant(domain, apiKey, senderDomain, senderLocalPart = null, leaseId) {
      const claim = normaliseClaim(senderDomain, senderLocalPart);
      if (leaseId !== undefined && leaseId !== null) assertLeaseId(leaseId);
      // Salts are per row, so a shared key is invisible to a lookup: it is found
      // by hashing the key under every other credential's salt, one scrypt each.
      // That runs before the write lock is taken, so a host with many
      // credentials does not hold up the service's own writes while it does.
      const checked = new Map<string, string>();
      const holder = otherHolderOf(db, domain, apiKey, checked);
      if (holder !== undefined) {
        throw new TenantRegistrationRefused('key-bound-to-another-credential', holder);
      }
      // One immediate transaction, so the remaining checks and the write see the
      // same rows even with the service or a second CLI process writing meanwhile.
      db.transaction(
        (tx) => {
          // Only a row added or rotated since the scan above still needs hashing.
          const late = otherHolderOf(tx, domain, apiKey, checked);
          if (late !== undefined) {
            throw new TenantRegistrationRefused('key-bound-to-another-credential', late);
          }
          assertNoNewOverlap(tx, domain, claim);
          const { salt, hash } = hashApiKey(apiKey);
          const row = {
            apiKeySalt: salt,
            apiKeyHash: hash,
            ...claim,
            ...(leaseId === undefined ? {} : { leaseId }),
          };
          tx.insert(tenants)
            .values({ domain, ...row })
            .onConflictDoUpdate({ target: tenants.domain, set: row })
            .run();
        },
        { behavior: 'immediate' }
      );
    },

    registerTenantKeyed(input, beforeWrite) {
      const { domain, apiKey, rotate, leaseId } = input;
      const claim = normaliseClaim(input.senderDomain, input.senderLocalPart);
      if (leaseId !== undefined) assertLeaseId(leaseId);
      // As registerTenant does, every slow hash runs before the write lock is taken: the new
      // key's hash, the repeat's one check, and a check of each other row that is new or has
      // changed since the last pass. The transaction only compares what was found, so a row that
      // changed meanwhile is judged again on its new content, outside the lock.
      const fresh = hashApiKey(apiKey);
      const checked = new Map<string, string>();
      for (let attempt = 0; attempt < KEYED_REGISTRATION_ATTEMPTS; attempt += 1) {
        const before = db.select().from(tenants).all();
        const own = before.find((row) => row.domain === domain);
        const repeatOf = own !== undefined && !rotate ? own : undefined;
        let ownMatches = false;
        if (repeatOf !== undefined) {
          ownMatches = keyMatchesSync(apiKey, {
            salt: repeatOf.apiKeySalt,
            hash: repeatOf.apiKeyHash,
          });
        } else {
          const holder = otherHolderOf(db, domain, apiKey, checked);
          if (holder !== undefined) {
            throw new TenantRegistrationRefused('key-bound-to-another-credential', holder);
          }
        }
        beforeWrite?.();
        const outcome = db.transaction(
          (tx): KeyedRegistration | 'changed' => {
            const now = tx.select().from(tenants).all();
            if (repeatOf !== undefined) {
              const row = now.find((r) => r.domain === domain);
              if (
                row === undefined ||
                row.apiKeySalt !== repeatOf.apiKeySalt ||
                row.apiKeyHash !== repeatOf.apiKeyHash
              ) {
                return 'changed';
              }
              const stored = normaliseClaim(row.senderDomain, row.senderLocalPart);
              const same =
                ownMatches &&
                stored.senderDomain === claim.senderDomain &&
                stored.senderLocalPart === claim.senderLocalPart &&
                (leaseId === undefined || leaseId === row.leaseId);
              return same ? 'unchanged' : 'different';
            }
            // The name was free at the read and is taken now: judge that row, never write over it.
            if (own === undefined && now.some((r) => r.domain === domain)) return 'changed';
            // Every other row must be one the pass above checked, with the same hash.
            for (const other of now) {
              if (other.domain !== domain && checked.get(other.domain) !== other.apiKeyHash) {
                return 'changed';
              }
            }
            assertNoNewOverlap(tx, domain, claim);
            const values = {
              apiKeySalt: fresh.salt,
              apiKeyHash: fresh.hash,
              ...claim,
              ...(leaseId === undefined ? {} : { leaseId }),
            };
            tx.insert(tenants)
              .values({ domain, ...values })
              .onConflictDoUpdate({ target: tenants.domain, set: values })
              .run();
            return 'written';
          },
          { behavior: 'immediate' }
        );
        if (outcome !== 'changed') return outcome;
      }
      throw new Error('the keys changed too often while registering; try again');
    },

    async verifyTenant(domain, apiKey) {
      const row = db.select().from(tenants).where(eq(tenants.domain, domain)).get();
      if (!row) {
        return null;
      }
      const ok = await verifyApiKey(apiKey, { salt: row.apiKeySalt, hash: row.apiKeyHash });
      return ok
        ? {
            domain: row.domain,
            senderDomain: row.senderDomain,
            senderLocalPart: row.senderLocalPart,
          }
        : null;
    },

    tenantExists(domain) {
      return (
        db
          .select({ domain: tenants.domain })
          .from(tenants)
          .where(eq(tenants.domain, domain))
          .get() !== undefined
      );
    },

    listTenants() {
      return db
        .select({
          domain: tenants.domain,
          senderDomain: tenants.senderDomain,
          senderLocalPart: tenants.senderLocalPart,
        })
        .from(tenants)
        .orderBy(asc(tenants.domain))
        .all();
    },

    setSenderDomain(domain, senderDomain) {
      return db.transaction(
        (tx) => {
          const row = tx.select().from(tenants).where(eq(tenants.domain, domain)).get();
          if (!row) return false;
          const claim = normaliseClaim(senderDomain, row.senderLocalPart);
          assertNoNewOverlap(tx, domain, claim);
          tx.update(tenants)
            .set({ senderDomain: claim.senderDomain })
            .where(eq(tenants.domain, domain))
            .run();
          return true;
        },
        { behavior: 'immediate' }
      );
    },

    setSenderLocalPart(domain, senderLocalPart) {
      return db.transaction(
        (tx) => {
          const row = tx.select().from(tenants).where(eq(tenants.domain, domain)).get();
          if (!row) return false;
          const claim = normaliseClaim(row.senderDomain, senderLocalPart);
          assertNoNewOverlap(tx, domain, claim);
          tx.update(tenants)
            .set({ senderLocalPart: claim.senderLocalPart })
            .where(eq(tenants.domain, domain))
            .run();
          return true;
        },
        { behavior: 'immediate' }
      );
    },

    removeTenant(domain) {
      const result = db.delete(tenants).where(eq(tenants.domain, domain)).run();
      return result.changes > 0;
    },

    tenantLease(domain) {
      const row = db
        .select({ leaseId: tenants.leaseId })
        .from(tenants)
        .where(eq(tenants.domain, domain))
        .get();
      return row?.leaseId ?? null;
    },

    setTenantLease(domain, leaseId) {
      assertLeaseId(leaseId);
      const result = db.update(tenants).set({ leaseId }).where(eq(tenants.domain, domain)).run();
      return result.changes > 0;
    },

    purgeLease(leaseId) {
      assertLeaseId(leaseId);
      return db.transaction(
        (tx) => {
          const batchIds = tx
            .select({ batchId: queueBatches.batchId })
            .from(queueBatches)
            .where(eq(queueBatches.leaseId, leaseId))
            .all()
            .map((row) => row.batchId);
          let recipients = 0;
          let batches = 0;
          for (const batchId of batchIds) {
            recipients += tx
              .delete(queueRecipients)
              .where(
                and(
                  eq(queueRecipients.batchId, batchId),
                  inArray(queueRecipients.status, UNDRAINED_STATUSES)
                )
              )
              .run().changes;
            const left = tx
              .select({ c: count() })
              .from(queueRecipients)
              .where(eq(queueRecipients.batchId, batchId))
              .get();
            if (left?.c === 0) {
              batches += tx
                .delete(queueBatches)
                .where(eq(queueBatches.batchId, batchId))
                .run().changes;
            }
          }
          return { recipients, batches };
        },
        { behavior: 'immediate' }
      );
    },

    recordEvent(event) {
      insertEvent(db, event);
    },

    listEvents(domain, { limit, offset, eventTypes }) {
      // Ghost only ever sends an OR-list of exact type names, so the filter
      // is a list match on the page, not a query-language parser.
      const rows = db
        .select()
        .from(events)
        .where(eq(events.domain, domain))
        .orderBy(asc(events.seq))
        .limit(limit)
        .offset(offset)
        .all();

      const filtered = eventTypes ? rows.filter((row) => eventTypes.includes(row.type)) : rows;

      return {
        events: filtered.map(({ seq: _seq, queueId: _queueId, ...event }) => event),
        nextOffset: offset + rows.length,
      };
    },

    addSuppression(domain, type, email) {
      assertSuppressionType(type);
      db.insert(suppressions).values({ domain, type, email }).onConflictDoNothing().run();
    },

    removeSuppression(domain, type, email, now = Date.now() / 1000) {
      assertSuppressionType(type);
      db.transaction((tx) => {
        const removed = tx
          .delete(suppressions)
          .where(
            and(
              eq(suppressions.domain, domain),
              eq(suppressions.type, type),
              eq(suppressions.email, email)
            )
          )
          .run().changes;
        if (type === 'bounces' && removed > 0) {
          tx.insert(suppressionRemovals)
            .values({ domain, recipient: email, removedAt: now })
            .onConflictDoUpdate({
              target: [suppressionRemovals.domain, suppressionRemovals.recipient],
              set: { removedAt: now },
            })
            .run();
        }
      });
    },

    isSuppressed(domain, type, email) {
      assertSuppressionType(type);
      return isSuppressedIn(db, domain, type, email);
    },

    enqueueBatch({ batchId, domain, emailId, payload, recipients: offered, now }) {
      db.transaction(
        (tx) => {
          // A recipient already queued or sent this newsletter is dropped, whichever
          // batch carried it; a failed or suppressed copy is not. Mail with no
          // email id is not checked. See store.md#a-replayed-batch-is-refused.
          const recipients =
            emailId === null || emailId === ''
              ? offered
              : offered.filter(
                  (recipient) =>
                    tx
                      .select({ one: sql<number>`1` })
                      .from(queueRecipients)
                      .innerJoin(queueBatches, eq(queueBatches.batchId, queueRecipients.batchId))
                      .where(
                        and(
                          eq(queueBatches.domain, domain),
                          eq(queueBatches.emailId, emailId),
                          eq(queueRecipients.recipient, recipient),
                          inArray(queueRecipients.status, REPLAY_REFUSING_STATUSES)
                        )
                      )
                      .limit(1)
                      .get() === undefined
                );
          if (recipients.length === 0 && offered.length > 0) {
            return;
          }
          // The lease is read in the same transaction as the insert, so a batch
          // is stamped with the lease its credential served at that moment.
          const leaseId =
            tx
              .select({ leaseId: tenants.leaseId })
              .from(tenants)
              .where(eq(tenants.domain, domain))
              .get()?.leaseId ?? null;
          tx.insert(queueBatches)
            .values({
              batchId,
              domain,
              emailId,
              payload: JSON.stringify(payload),
              createdAt: now,
              leaseId,
            })
            .run();
          for (const recipient of recipients) {
            tx.insert(queueRecipients)
              .values({ id: randomUUID(), batchId, recipient, availableAt: now })
              .run();
          }
        },
        { behavior: 'immediate' }
      );
    },

    claimForDrain(now, leaseSeconds, limit, canSend) {
      return db.transaction(
        (tx) => {
          const candidates = tx
            .select({
              id: queueRecipients.id,
              batchId: queueRecipients.batchId,
              recipient: queueRecipients.recipient,
              drainCount: queueRecipients.drainCount,
              domain: queueBatches.domain,
              emailId: queueBatches.emailId,
              payload: queueBatches.payload,
            })
            .from(queueRecipients)
            .innerJoin(queueBatches, eq(queueBatches.batchId, queueRecipients.batchId))
            .where(
              or(
                and(eq(queueRecipients.status, 'pending'), lte(queueRecipients.availableAt, now)),
                and(eq(queueRecipients.status, 'held'), lte(queueRecipients.heldUntil, now))
              )
            )
            // Login mail first, so it is never queued behind a bulk batch enqueued earlier.
            // Within a class, a row never offered before (drainCount 0) goes ahead of any row
            // offered before, so one refused recipient cannot hold back the rest of its class;
            // then oldest batch first. rowid is enqueue order within a batch; SQLite-only,
            // and the one ordering key the schema lacks. See store.md#claiming-for-drain.
            .orderBy(
              asc(MAIL_CLASS_RANK),
              asc(sql`CASE WHEN ${queueRecipients.drainCount} = 0 THEN 0 ELSE 1 END`),
              asc(queueBatches.createdAt),
              asc(sql`${queueRecipients}.rowid`)
            )
            .limit(limit)
            .all();

          const drained: DrainedRecipient[] = [];

          for (const row of candidates) {
            if (
              SUPPRESSION_TYPES.some((type) => isSuppressedIn(tx, row.domain, type, row.recipient))
            ) {
              tx.update(queueRecipients)
                .set({ status: 'suppressed', heldUntil: null })
                .where(eq(queueRecipients.id, row.id))
                .run();
              maybeCompleteBatch(tx, row.batchId, now);
              continue;
            }

            if (!isSafeRecipientAddress(row.recipient)) {
              tx.update(queueRecipients)
                .set({ status: 'failed', heldUntil: null, lastError: 'Invalid recipient address' })
                .where(eq(queueRecipients.id, row.id))
                .run();
              // Recorded so Ghost's events polling learns of this terminal failure.
              insertEvent(tx, {
                domain: row.domain,
                type: 'failed',
                severity: 'permanent',
                recipient: row.recipient,
                emailId: row.emailId,
                providerMessageId: null,
                timestamp: now,
                errorCode: null,
                errorMessage: 'Invalid recipient address',
              });
              maybeCompleteBatch(tx, row.batchId, now);
              continue;
            }

            if (canSend && !canSend()) {
              // Throttled: this row and every later candidate stay exactly as they were,
              // a lapsed lease keeping its original held_until. See store.md#claiming-for-drain.
              break;
            }

            const drainCount = row.drainCount + 1;
            tx.update(queueRecipients)
              .set({
                status: 'held',
                drainCount,
                heldUntil: now + holdSecondsAfter(drainCount, leaseSeconds, row.emailId),
              })
              .where(eq(queueRecipients.id, row.id))
              .run();
            drained.push({
              id: row.id,
              batchId: row.batchId,
              domain: row.domain,
              emailId: row.emailId,
              payload: JSON.parse(row.payload) as QueueBatchPayload,
              recipient: row.recipient,
              drainCount,
            });
          }

          return drained;
        },
        { behavior: 'immediate' }
      );
    },

    ackDrain(acks, now) {
      return db.transaction(
        (tx) => {
          const acked: string[] = [];
          const alreadyHandled: string[] = [];
          const unknown: string[] = [];

          for (const { id, drainCount } of acks) {
            const row = tx
              .select({
                batchId: queueRecipients.batchId,
                status: queueRecipients.status,
                drainCount: queueRecipients.drainCount,
              })
              .from(queueRecipients)
              .where(eq(queueRecipients.id, id))
              .get();
            if (!row) {
              unknown.push(id);
            } else if (row.status === 'sent' || row.status === 'delivered') {
              alreadyHandled.push(id);
            } else if (row.status !== 'held' || row.drainCount !== drainCount) {
              // Lapsed and reclaimed, resolved otherwise, or re-offered to a newer claim.
              unknown.push(id);
            } else {
              tx.update(queueRecipients)
                .set({ status: 'sent', heldUntil: null })
                .where(eq(queueRecipients.id, id))
                .run();
              maybeCompleteBatch(tx, row.batchId, now);
              acked.push(id);
            }
          }

          return { acked, alreadyHandled, unknown };
        },
        { behavior: 'immediate' }
      );
    },

    recordOutcomes(outcomes, now) {
      const newlySuppressed: string[] = [];
      const result = db.transaction(
        (tx) => {
          const recorded: string[] = [];
          const alreadyHandled: string[] = [];
          const unknown: string[] = [];

          for (const report of outcomes) {
            const row = tx
              .select({
                status: queueRecipients.status,
                drainCount: queueRecipients.drainCount,
                recipient: queueRecipients.recipient,
                domain: queueBatches.domain,
                emailId: queueBatches.emailId,
              })
              .from(queueRecipients)
              .innerJoin(queueBatches, eq(queueBatches.batchId, queueRecipients.batchId))
              .where(eq(queueRecipients.id, report.id))
              .get();
            if (!row || row.drainCount !== report.drainCount) {
              unknown.push(report.id);
              continue;
            }
            if (row.status === 'delivered' || (row.status === 'failed' && row.drainCount > 0)) {
              alreadyHandled.push(report.id);
              continue;
            }
            if (row.status !== 'sent') {
              // Not acked yet (or never drained): the drainer has no outcome to give.
              unknown.push(report.id);
              continue;
            }

            const base = {
              domain: row.domain,
              recipient: row.recipient,
              emailId: row.emailId,
              providerMessageId: null,
              timestamp: now,
              queueId: report.id,
            };
            if (report.outcome === 'delivered') {
              tx.update(queueRecipients)
                .set({ status: 'delivered' })
                .where(eq(queueRecipients.id, report.id))
                .run();
              insertEvent(tx, {
                ...base,
                type: 'delivered',
                severity: null,
                errorCode: null,
                errorMessage: null,
              });
            } else if (report.severity === 'permanent') {
              tx.update(queueRecipients)
                .set({
                  status: 'failed',
                  lastError: report.message ?? 'Permanent delivery failure',
                })
                .where(eq(queueRecipients.id, report.id))
                .run();
              insertEvent(tx, {
                ...base,
                type: 'failed',
                severity: 'permanent',
                errorCode: report.code ?? null,
                errorMessage: report.message ?? null,
              });
              tx.insert(suppressions)
                .values({ domain: row.domain, type: 'bounces', email: row.recipient })
                .onConflictDoNothing()
                .run();
            } else {
              // Temporary: the receiving MTA may still deliver, so the row stays 'sent'
              // (accepted) and a later final outcome can still arrive.
              insertEvent(tx, {
                ...base,
                type: 'failed',
                severity: 'temporary',
                errorCode: report.code ?? null,
                errorMessage: report.message ?? null,
              });
              const inARow = temporaryFailuresInARow(tx, row.domain, row.recipient);
              if (
                inARow >= REPEATED_TEMPORARY_FAILURE_LIMIT &&
                suppressAfterTemporaryFailures(tx, row.domain, row.recipient)
              ) {
                newlySuppressed.push(row.domain);
              }
            }
            recorded.push(report.id);
          }

          return { recorded, alreadyHandled, unknown };
        },
        { behavior: 'immediate' }
      );
      // Logged only now that the transaction has committed. Domain and reason, never an address.
      for (const domain of newlySuppressed) {
        log.info('address_suppressed', {
          reason: 'repeated_temporary_failures',
          domain,
          limit: REPEATED_TEMPORARY_FAILURE_LIMIT,
        });
      }
      return result;
    },

    oldestUndrainedAgeSeconds(now) {
      const row = db
        .select({ oldest: min(queueBatches.createdAt) })
        .from(queueRecipients)
        .innerJoin(queueBatches, eq(queueBatches.batchId, queueRecipients.batchId))
        .where(inArray(queueRecipients.status, UNDRAINED_STATUSES))
        .get();
      const oldest = row?.oldest ?? null;
      return oldest === null ? null : now - oldest;
    },

    countUndrainedRecipients() {
      const row = db
        .select({ c: count() })
        .from(queueRecipients)
        .where(inArray(queueRecipients.status, UNDRAINED_STATUSES))
        .get();
      return row?.c ?? 0;
    },

    cleanupCompletedBatches(olderThan) {
      return db.transaction(
        (tx) => {
          const rows = tx
            .select({ batchId: queueBatches.batchId })
            .from(queueBatches)
            .where(
              and(isNotNull(queueBatches.completedAt), lt(queueBatches.completedAt, olderThan))
            )
            .all();
          for (const { batchId } of rows) {
            tx.delete(queueRecipients).where(eq(queueRecipients.batchId, batchId)).run();
            tx.delete(queueBatches).where(eq(queueBatches.batchId, batchId)).run();
          }
          return rows.length;
        },
        { behavior: 'immediate' }
      );
    },

    pruneEvents(olderThan) {
      return db.transaction((tx) => {
        const pruned = tx.delete(events).where(lt(events.timestamp, olderThan)).run().changes;
        // A removal older than the cutoff has no surviving event it could stop.
        tx.delete(suppressionRemovals).where(lt(suppressionRemovals.removedAt, olderThan)).run();
        return pruned;
      });
    },

    ping() {
      db.select({ c: count() }).from(tenants).get();
    },

    close() {
      client.close();
    },
  };
}
