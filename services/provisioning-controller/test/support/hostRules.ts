/**
 * The parsing rules of the two host programs a promotion talks to, copied here so the documents the
 * controller builds are run through what the hosts really accept (ghost-platform#1530, decision 6).
 *
 * Sources, each at the head named; heads move, so re-read them before changing a rule:
 * - shared-infra#1660 `ansible/roles/export_bundler/files/export_entry.py` at
 *   98f164eb008cafeb885cb2a78ca5570602cb7818 (the demo host's `export-approved`);
 * - shared-infra#1661 `ansible/roles/tenant_entry/files/branchleft_tenant_entry.py` at
 *   44f47a1a9ab1b338215f230b12f89e625256a184 (the tenant host's `import-key`, `import-status`, `import`).
 */

export const EXPORT_ENTRY_SOURCE_HEAD = '98f164eb008cafeb885cb2a78ca5570602cb7818';
export const TENANT_ENTRY_SOURCE_HEAD = '44f47a1a9ab1b338215f230b12f89e625256a184';

export interface Verdict {
  readonly ok: boolean;
  /** Empty when ok. */
  readonly reason: string;
}
const ok: Verdict = { ok: true, reason: '' };
const no = (reason: string): Verdict => ({ ok: false, reason });

// ---- export_entry.py @ EXPORT_ENTRY_SOURCE_HEAD ----

const SLOT = /^demo-[0-9]{1,2}$/;
const RECIPIENT = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;
const EXPORT_PROMOTION = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._#/:-]{0,127}$/;
const INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const APPROVED_REQUEST = /^export-approved (demo-[0-9]{1,2}) ([A-Za-z0-9][A-Za-z0-9-]{7,63})$/;
const MAX_DOCUMENT_BYTES = 4096;
const WINDOW_MS = 24 * 60 * 60 * 1000;
export const DOCUMENT_KEYS = [
  'slug',
  'demo_id',
  'promotion_id',
  'attempt_id',
  'consent_record_id',
  'consent_recorded_at',
  'approval_id',
  'approved_at',
  'recipient',
  'expires_at',
] as const;

export function exportParseCommand(command: string): { slot: string; attempt: string } | undefined {
  const match = APPROVED_REQUEST.exec(command);
  return match === null ? undefined : { slot: match[1] as string, attempt: match[2] as string };
}

function instant(value: unknown): number | undefined {
  if (typeof value !== 'string' || !INSTANT.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
}

/** `parse_document`: the whole document, checked as the demo host checks it. */
export function exportParseDocument(
  raw: string,
  request: { slot: string; attempt: string },
  record: { demoId: string },
  now: Date
): Verdict {
  if (Buffer.byteLength(raw, 'utf8') > MAX_DOCUMENT_BYTES) return no('document-too-long');
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return no('bad-document');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    return no('bad-document');
  }
  const doc = decoded as Record<string, unknown>;
  const keys = Object.keys(doc).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...DOCUMENT_KEYS].sort())) return no('bad-document');
  if (doc['slug'] !== request.slot || doc['demo_id'] !== record.demoId) return no('wrong-demo');
  if (doc['attempt_id'] !== request.attempt) return no('wrong-attempt');
  if (typeof doc['recipient'] !== 'string' || !RECIPIENT.test(doc['recipient']))
    return no('bad-key');
  for (const [name, pattern] of [
    ['promotion_id', EXPORT_PROMOTION],
    ['consent_record_id', ID],
    ['approval_id', ID],
  ] as const) {
    const value = doc[name];
    if (typeof value !== 'string' || !pattern.test(value)) return no('bad-document');
  }
  const consentAt = instant(doc['consent_recorded_at']);
  const approvedAt = instant(doc['approved_at']);
  const expiresAt = instant(doc['expires_at']);
  if (consentAt === undefined || approvedAt === undefined || expiresAt === undefined) {
    return no('bad-document');
  }
  if (approvedAt > now.getTime()) return no('not-yet-approved');
  if (consentAt > approvedAt) return no('bad-document');
  if (expiresAt <= now.getTime() || expiresAt - approvedAt > WINDOW_MS) return no('expired');
  return ok;
}

export const isAttemptId = (value: string): boolean => ATTEMPT.test(value);
export const isDemoHostSlot = (value: string): boolean => SLOT.test(value);

// ---- branchleft_tenant_entry.py @ TENANT_ENTRY_SOURCE_HEAD ----

const REQUEST = /^([a-z][a-z-]{0,15}) ([a-z0-9-]{1,26})$/;
const SLUG = /^[a-z]([a-z0-9-]{0,24}[a-z0-9])?$/;
const TENANT_PROMOTION = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SITE_URL = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?$/;
const HEADER_LIMIT = 1024;
const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const TENANT_VERBS = [
  'status',
  'claim',
  'secrets',
  'stack',
  'enable',
  'key',
  'owner',
  'restack',
  'import-key',
  'import',
  'await-import',
  'import-status',
] as const;

/** `parse_request` and the slug check. */
export function tenantParseRequest(verb: string, slug: string): Verdict {
  const match = REQUEST.exec(`${verb} ${slug}`);
  if (match === null) return no('request-shape');
  if (!(TENANT_VERBS as readonly string[]).includes(verb)) return no('unknown-verb');
  if (!SLUG.test(slug)) return no('slug-shape');
  return ok;
}

/** `read_payload` with `text_field(payload, "promotion", PROMOTION_PATTERN)`. */
export function tenantParsePromotionPayload(
  payload: Readonly<Record<string, unknown>> | undefined,
  verb: string = 'import-status'
): Verdict {
  // `import-status` reads no document (the host's transcript: stdin null).
  if (verb === 'import-status') return payload === undefined ? ok : no('payload-keys');
  if (payload === undefined) return no('payload-keys');
  const keys = Object.keys(payload).sort();
  // `import-key` names the attempt too (shared-infra#1686: `promotion` and `attempt`, `approved_at` optional).
  const allowed =
    verb === 'import-key'
      ? [
          ['attempt', 'promotion'],
          ['approved_at', 'attempt', 'promotion'],
        ]
      : [['promotion']];
  if (!allowed.some((a) => JSON.stringify(a) === JSON.stringify(keys))) return no('payload-keys');
  const value = payload['promotion'];
  if (typeof value !== 'string' || !TENANT_PROMOTION.test(value)) return no('field-promotion');
  if (
    verb === 'import-key' &&
    !(typeof payload['attempt'] === 'string' && TENANT_ATTEMPT.test(payload['attempt']))
  )
    return no('field-attempt');
  return ok;
}

/** `read_import_header`: one JSON object line, exactly these keys, checked field by field. */
export function tenantParseImportHeader(line: string): Verdict {
  if (Buffer.byteLength(line, 'utf8') > HEADER_LIMIT + 1) return no('header-too-large');
  if (!line.endsWith('\n')) return no('header-short');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return no('header-json');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return no('header-keys');
  const header = parsed as Record<string, unknown>;
  const keys = Object.keys(header).sort();
  if (
    JSON.stringify(keys) !==
    JSON.stringify(['attempt', 'colour', 'demo_origin', 'length', 'promotion', 'sha256'])
  ) {
    return no('header-keys');
  }
  if (header['colour'] !== 'a' && header['colour'] !== 'b') return no('field-colour');
  const text = (name: string, pattern: RegExp): boolean =>
    typeof header[name] === 'string' && pattern.test(header[name] as string);
  if (!text('promotion', TENANT_PROMOTION)) return no('field-promotion');
  if (!text('attempt', TENANT_ATTEMPT)) return no('field-attempt');
  if (!text('demo_origin', SITE_URL)) return no('field-demo_origin');
  if (!text('sha256', SHA256_HEX)) return no('field-sha256');
  const length = header['length'];
  if (
    typeof length !== 'number' ||
    !Number.isInteger(length) ||
    length <= 0 ||
    length > MAX_BUNDLE_BYTES
  ) {
    return no('field-length');
  }
  return ok;
}

/** The tenant host's attempt pattern: one try at one promotion's import. */
export const TENANT_ATTEMPT = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** What `import-key` prints: the public key alone, one line. */
export function tenantKeyReply(stdout: string): string | undefined {
  const lines = stdout.split('\n');
  if (lines.length !== 2 || lines[1] !== '') return undefined;
  return RECIPIENT.test(lines[0] as string) ? (lines[0] as string) : undefined;
}

/** What `import-status` prints: `state=none`, or `state=<awaiting|passed> promotion=<id>`. */
export function tenantStatusLine(
  state: 'none' | 'awaiting' | 'passed' | 'publishing',
  promotion: string
): string {
  return state === 'none' ? 'state=none\n' : `state=${state} promotion=${promotion}\n`;
}

/** The exit codes of the tenant program. */
export const TENANT_EXIT = { done: 0, refused: 1, usage: 2, busy: 3, failed: 4 } as const;
