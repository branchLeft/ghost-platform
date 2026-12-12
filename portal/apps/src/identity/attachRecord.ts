import {
  OrganisationRefusedError,
  type AttachOutcome,
} from 'ghost-platform-portal-data/identity-attacher';
import { parseResults, ResultsFormatError } from './files.js';

/** The one thing the record program needs of the database layer. */
export interface AttachSink {
  attach(accountId: string, organisationId: string): Promise<AttachOutcome>;
}

export interface RecordSummary {
  readonly recorded: number;
  readonly notAttachable: number;
  readonly drift: number;
  readonly refused: number;
  readonly failed: number;
  /** The file was refused whole: nothing was recorded. */
  readonly malformed: boolean;
}

/**
 * Records what the identity command made: for each `attached` entry, the database changes the
 * account's placeholder to the organisation, once, and not for a departed tenant. A `failed` entry
 * changes nothing; its fixed code is logged against the account so the owner's screen can say why.
 * Every log line is an account id and a fixed word, never an organisation id, name, key or address.
 *
 * `listed`, when given, is the set of accounts the work list named: an entry for any other account
 * is refused and not sent to the database.
 *
 * The run is clean (`ok`) when every entry was recorded or already recorded, was one the tenant's
 * departure made unattachable, or was a failure the command reported. A drift (the account already
 * holds a different organisation), a refusal, or a malformed file is not.
 */
export async function recordResults(
  sink: AttachSink,
  text: string,
  log: (line: string) => void,
  listed?: ReadonlySet<string>
): Promise<{ readonly ok: boolean; readonly summary: RecordSummary }> {
  const empty = { recorded: 0, notAttachable: 0, drift: 0, refused: 0, failed: 0 };
  let entries;
  try {
    entries = parseResults(text);
  } catch (error) {
    if (!(error instanceof ResultsFormatError)) throw error;
    log(`identity: results refused whole: ${error.rule}`);
    return { ok: false, summary: { ...empty, malformed: true } };
  }
  const count = { ...empty };
  for (const entry of entries) {
    if (listed !== undefined && !listed.has(entry.accountId)) {
      count.refused += 1;
      log(`identity: ${entry.accountId} refused: not in the work list`);
      continue;
    }
    if (entry.outcome === 'failed') {
      count.failed += 1;
      log(`identity: ${entry.accountId} failed: ${entry.code}`);
      continue;
    }
    try {
      const outcome = await sink.attach(entry.accountId, entry.organisationId);
      if (outcome === 'recorded') count.recorded += 1;
      else if (outcome === 'not_attachable') count.notAttachable += 1;
      else count.drift += 1;
      log(`identity: ${entry.accountId} ${outcome}`);
    } catch (error) {
      if (!(error instanceof OrganisationRefusedError)) throw error;
      count.refused += 1;
      log(`identity: ${entry.accountId} refused: ${error.reason}`);
    }
  }
  return {
    ok: count.drift === 0 && count.refused === 0,
    summary: { ...count, malformed: false },
  };
}
