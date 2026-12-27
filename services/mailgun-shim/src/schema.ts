import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// The store's schema. drizzle-kit diffs this file against drizzle/'s last
// snapshot to write each new migration; see store.md#schema-and-migrations.

export const tenants = sqliteTable(
  'tenants',
  {
    domain: text('domain').primaryKey(),
    apiKeySalt: text('api_key_salt').notNull(),
    apiKeyHash: text('api_key_hash').notNull(),
    senderDomain: text('sender_domain'),
    // The one From local part this credential may send as, lower-cased; null
    // means any local part at the sender domain. See store.md#sender-local-part.
    senderLocalPart: text('sender_local_part'),
    // The demo lease this credential currently serves (a ULID), stamped onto
    // every batch it enqueues so a recycle can purge that lease's unsent mail
    // and nothing else. Null for a credential that serves no lease. See
    // store.md#the-lease-a-batch-belongs-to.
    leaseId: text('lease_id'),
  },
  (table) => [
    // Backstop for the store's own check: one address, one credential. SQLite
    // treats NULLs as distinct, so an unrestricted row never collides here.
    uniqueIndex('idx_tenants_sender_address').on(table.senderDomain, table.senderLocalPart),
  ]
);

export const events = sqliteTable(
  'events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    id: text('id').notNull(),
    domain: text('domain').notNull(),
    type: text('type').notNull(),
    severity: text('severity'),
    recipient: text('recipient').notNull(),
    emailId: text('email_id'),
    providerMessageId: text('provider_message_id'),
    timestamp: real('timestamp').notNull(),
    errorCode: integer('error_code'),
    errorMessage: text('error_message'),
    // The queue row a report is about (queue_recipients.id): the message's own
    // identity, which counts a message once. Null for events written before it.
    // Not part of the public event shape. See store.md#temporary-failures-in-a-row.
    queueId: text('queue_id'),
  },
  (table) => [
    index('idx_events_domain_seq').on(table.domain, table.seq),
    // The temporary-failure walk reads one address's events at one domain.
    index('idx_events_recipient_time').on(table.domain, table.recipient, table.timestamp),
  ]
);

export const suppressions = sqliteTable(
  'suppressions',
  {
    domain: text('domain').notNull(),
    type: text('type').notNull(),
    email: text('email').notNull(),
  },
  (table) => [primaryKey({ columns: [table.domain, table.type, table.email] })]
);

// The time an operator last removed a bounces suppression, in seconds (the
// clock the events use). One row per address; removing again moves the time.
// See store.md#temporary-failures-in-a-row.
export const suppressionRemovals = sqliteTable(
  'suppression_removals',
  {
    domain: text('domain').notNull(),
    recipient: text('recipient').notNull(),
    removedAt: real('removed_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.domain, table.recipient] })]
);

export const queueBatches = sqliteTable(
  'queue_batches',
  {
    batchId: text('batch_id').primaryKey(),
    domain: text('domain').notNull(),
    emailId: text('email_id'),
    payload: text('payload').notNull(),
    createdAt: real('created_at').notNull(),
    completedAt: real('completed_at'),
    // The submitting credential's lease at enqueue, never read back from the
    // credential later: a batch keeps the lease it was submitted under.
    leaseId: text('lease_id'),
  },
  (table) => [
    // Finds the batches of one newsletter for one domain, so enqueueBatch can
    // refuse a replayed recipient. See store.md#a-replayed-batch-is-refused.
    index('idx_queue_batches_domain_email').on(table.domain, table.emailId),
    index('idx_queue_batches_lease').on(table.leaseId),
  ]
);

// `id` is the drain-facing identity, stable across re-offers; the primary key
// stays (batch_id, recipient) because enqueue de-duplication relies on it.
export const queueRecipients = sqliteTable(
  'queue_recipients',
  {
    id: text('id').notNull(),
    batchId: text('batch_id').notNull(),
    recipient: text('recipient').notNull(),
    status: text('status').notNull().default('pending'),
    drainCount: integer('drain_count').notNull().default(0),
    availableAt: real('available_at').notNull(),
    heldUntil: real('held_until'),
    lastError: text('last_error'),
  },
  (table) => [
    primaryKey({ columns: [table.batchId, table.recipient] }),
    uniqueIndex('idx_queue_recipients_id').on(table.id),
    index('idx_queue_recipients_status_available').on(table.status, table.availableAt),
    index('idx_queue_recipients_status_held_until').on(table.status, table.heldUntil),
  ]
);
