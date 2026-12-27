import { ACCEPTABLE_KINDS } from './schema.js';
import type { documentAcceptance, documentVersion } from './schema.js';
import type { AcceptableKind, DocumentKind, SubprocessorEntry } from './schema.js';

export { ACCEPTABLE_KINDS, DOCUMENT_KINDS } from './schema.js';
export type { AcceptableKind, DocumentKind, SubprocessorEntry } from './schema.js';

export { SUBPROCESSOR_NOTICE_DAYS } from './schema.js';

/** A published version as the portals show it. */
export interface DocumentView {
  kind: DocumentKind;
  version: number;
  title: string;
  body: string;
  entries: SubprocessorEntry[];
  publishedAt: Date;
  effectiveAt: Date;
  noticeDays: number;
}

/** What a tenant accepted: the acceptance and the immutable version it points at. */
export interface AcceptanceView {
  kind: AcceptableKind;
  version: number;
  acceptedBy: string;
  /** The name held with the acceptance, or null when the sign-in gave none. */
  acceptedName: string | null;
  /** The confirmed address held with the acceptance, or null when none was held. */
  acceptedAddress: string | null;
  acceptedAt: Date;
  title: string;
  effectiveAt: Date;
}

export function deriveDocumentView(row: typeof documentVersion.$inferSelect): DocumentView {
  return {
    kind: row.kind as DocumentKind,
    version: row.version,
    title: row.title,
    body: row.body,
    entries: row.entries,
    publishedAt: row.publishedAt,
    effectiveAt: row.effectiveAt,
    noticeDays: row.noticeDays,
  };
}

export function deriveAcceptanceView(
  acceptance: typeof documentAcceptance.$inferSelect,
  version: typeof documentVersion.$inferSelect
): AcceptanceView {
  return {
    kind: acceptance.kind as AcceptableKind,
    version: acceptance.version,
    acceptedBy: acceptance.acceptedBy,
    acceptedName: acceptance.acceptedName,
    acceptedAddress: acceptance.acceptedAddress,
    acceptedAt: acceptance.acceptedAt,
    title: version.title,
    effectiveAt: version.effectiveAt,
  };
}

/**
 * A sub-processor list version announced but not yet in force: what tenants
 * are given notice of. It is never the current version; `added` and `removed`
 * name the entries that differ from the list in force.
 */
export interface UpcomingView {
  document: DocumentView;
  added: SubprocessorEntry[];
  removed: SubprocessorEntry[];
}

/**
 * The documents among `current` a tenant has not accepted at that version, in
 * the order of `ACCEPTABLE_KINDS`. The one rule behind the tenant's own view
 * of what awaits it and the gate the promotion waits on: a kind with no
 * version in force is nothing to accept, and a new version of a kind accepted
 * before is pending again, because acceptance belongs to a version.
 */
export function pendingDocuments(
  current: readonly DocumentView[],
  accepted: readonly { readonly kind: string; readonly version: number }[]
): DocumentView[] {
  const have = new Set(accepted.map((row) => `${row.kind}:${row.version}`));
  return ACCEPTABLE_KINDS.flatMap((kind) => {
    const inForce = current.find((document) => document.kind === kind);
    return inForce !== undefined && !have.has(`${inForce.kind}:${inForce.version}`)
      ? [inForce]
      : [];
  });
}

/** Acceptance of a version that is not the current one for its kind. */
export class NotCurrentVersionError extends Error {
  constructor(
    readonly kind: string,
    readonly version: number
  ) {
    super(`${kind} version ${version} is not the current version`);
    this.name = 'NotCurrentVersionError';
  }
}

/** The gate: a tenant has not accepted the current version of every document it must. */
export class TermsNotAcceptedError extends Error {
  constructor(readonly pending: readonly DocumentView[]) {
    super(`not accepted: ${pending.map((d) => `${d.kind} v${d.version}`).join(', ')}`);
    this.name = 'TermsNotAcceptedError';
  }
}

/** A publication the notice rule or the version rule refuses. */
export class InvalidPublicationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPublicationError';
  }
}
