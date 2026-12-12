import {
  ClaimRefused,
  parseClaim,
  type ClaimInput,
  type ClaimOutcome,
} from 'ghost-platform-portal-data/owner';

/**
 * Takes a placement report from the provisioning controller's host and records what is in it, and
 * nothing else. The report is data from another machine, so it is read as such:
 *
 * - it is cut off at a size before it is parsed, and one past the limit is refused unread;
 * - it must be one object of exactly the fields below, each a name or a whole number of the shape
 *   the host's allocator makes. An extra field, a missing one, a value of another type or a
 *   duplicate tenant refuses the whole report and nothing is written;
 * - nothing in it is ever a path, a command or an address: its text is matched against fixed
 *   patterns and handed to the register as a value, and no field is used to open, run or fetch;
 * - each entry goes through `OwnerDb.recordClaim`, which fills a port or uid that is empty, finds an
 *   equal one, or refuses, and only for a tenant already placed on that slot. This program has no
 *   other write: it cannot create, move or remove a placement.
 *
 * The program that runs it is not trusted to have read the right file: the control host's root
 * program checks the file's owner and mode and hands over its bytes, and this side checks them
 * again as text. The journal gets counts and fixed codes, never an id, a slot name or a number.
 */

/** The most a report may be: 200 tenants of about 150 bytes each, with room to spare. */
export const MAX_REPORT_BYTES = 64 * 1024;
export const MAX_REPORT_TENANTS = 200;
export const REPORT_VERSION = 1;

export const REPORT_REFUSALS = ['REPORT_TOO_LONG', 'REPORT_INVALID'] as const;
export type ReportRefusal = (typeof REPORT_REFUSALS)[number];

export class ReportRefused extends Error {
  constructor(readonly code: ReportRefusal) {
    super(`the report was refused: ${code}`);
    this.name = 'ReportRefused';
  }
}

const REPORT_KEYS = 'tenants,version';
const ENTRY_KEYS = 'port,slot,tenantId,uid';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const keysOf = (value: Record<string, unknown>): string => Object.keys(value).sort().join(',');

/** The claims in a report, or `ReportRefused`. Reads nothing, opens nothing, runs nothing. */
export function parseReport(text: string): readonly ClaimInput[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_REPORT_BYTES)
    throw new ReportRefused('REPORT_TOO_LONG');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ReportRefused('REPORT_INVALID');
  }
  if (!isRecord(raw) || keysOf(raw) !== REPORT_KEYS || raw['version'] !== REPORT_VERSION) {
    throw new ReportRefused('REPORT_INVALID');
  }
  const tenants = raw['tenants'];
  if (!Array.isArray(tenants) || tenants.length > MAX_REPORT_TENANTS) {
    throw new ReportRefused('REPORT_INVALID');
  }
  const seen = new Set<string>();
  return tenants.map((entry: unknown): ClaimInput => {
    if (!isRecord(entry) || keysOf(entry) !== ENTRY_KEYS) throw new ReportRefused('REPORT_INVALID');
    try {
      const claim = parseClaim({
        tenantId: entry['tenantId'],
        slotName: entry['slot'],
        port: entry['port'],
        uid: entry['uid'],
      });
      if (seen.has(claim.tenantId)) throw new ReportRefused('REPORT_INVALID');
      seen.add(claim.tenantId);
      return claim;
    } catch (error) {
      if (error instanceof ReportRefused) throw error;
      throw new ReportRefused('REPORT_INVALID');
    }
  });
}

/** The one write this program can make. */
export interface ClaimSink {
  recordClaim(claim: ClaimInput): Promise<ClaimOutcome>;
}

export interface RecordSummary {
  /** The report was read whole and every entry was tried. */
  readonly accepted: boolean;
  readonly recorded: number;
  readonly unchanged: number;
  /** The register has no such tenant yet: a quiet no-op, since the next run may find it. */
  readonly skipped: number;
  readonly refused: number;
  /** The register could not be reached or written: the run stopped there, the rest left for the next. */
  readonly failed: number;
}

const NOTHING: RecordSummary = {
  accepted: false,
  recorded: 0,
  unchanged: 0,
  skipped: 0,
  refused: 0,
  failed: 0,
};

/**
 * Records every claim in a report, in order. A claim the register refuses is counted and the next is
 * tried; a failure of the register itself stops the run, because the entries after it would fail
 * the same way, and the next run finds what was recorded as already equal.
 */
export async function recordPlacement(options: {
  readonly sink: ClaimSink;
  /** The report text, or null for a stream that was longer than the limit. */
  readonly report: string | null;
  readonly log: (line: string) => void;
}): Promise<RecordSummary> {
  const { sink, report, log } = options;
  let claims: readonly ClaimInput[];
  try {
    if (report === null) throw new ReportRefused('REPORT_TOO_LONG');
    claims = parseReport(report);
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    log(`placement: ${error.code}; nothing written`);
    return NOTHING;
  }
  let recorded = 0;
  let unchanged = 0;
  let skipped = 0;
  let refused = 0;
  let failed = 0;
  for (const [index, claim] of claims.entries()) {
    try {
      const outcome = await sink.recordClaim(claim);
      if (outcome === 'recorded') recorded += 1;
      else unchanged += 1;
      log(`placement: entry ${String(index + 1)} ${outcome}`);
    } catch (error) {
      if (error instanceof ClaimRefused && error.code === 'TENANT_UNKNOWN') {
        // A finished run for a tenant the register does not hold (yet): not a fault of this run.
        skipped += 1;
        log(
          `placement: entry ${String(index + 1)} skipped TENANT_UNKNOWN: not in the register yet`
        );
        continue;
      }
      if (error instanceof ClaimRefused) {
        refused += 1;
        log(`placement: entry ${String(index + 1)} refused ${error.code}`);
        continue;
      }
      failed += 1;
      // The error's name alone: its message can carry connection details.
      log(
        `placement: entry ${String(index + 1)} failed ${error instanceof Error ? error.name : typeof error}; stopped`
      );
      break;
    }
  }
  log(
    `placement: done recorded=${String(recorded)} unchanged=${String(unchanged)} skipped=${String(skipped)} refused=${String(refused)} failed=${String(failed)}`
  );
  return { accepted: true, recorded, unchanged, skipped, refused, failed };
}
