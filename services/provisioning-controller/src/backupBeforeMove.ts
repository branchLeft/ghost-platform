/**
 * The gate a site move passes before the rollout moves a site to a new Ghost version
 * (workspace#6109). A move is refused, with a named reason, unless the backup check port reports a
 * backup of that site's database that finished no more than `maxAgeMs` before `now`. With no port
 * configured it refuses: closed by default. The clock and the port are inputs; nothing else is read.
 */

/** Reads when the newest finished backup of a site's database was taken. */
export interface BackupCheckPort {
  /** The finish time of the newest backup for the site, or undefined when there is none. */
  latestBackupAt(siteId: string): Promise<Date | undefined>;
}

export type BackupGateReason =
  | 'no-backup-check-configured'
  | 'invalid-max-age'
  | 'backup-check-failed'
  | 'no-backup-on-record'
  | 'backup-in-future'
  | 'backup-too-old';

export type BackupGateResult =
  | { readonly allowed: true; readonly latestBackupAt: Date }
  | { readonly allowed: false; readonly reason: BackupGateReason };

export interface BackupGateInput {
  readonly siteId: string;
  readonly now: Date;
  /** The stated age limit, in milliseconds. Required: there is no default. */
  readonly maxAgeMs: number;
  /** The backup check adapter. Undefined means none is configured, and the move is refused. */
  readonly port: BackupCheckPort | undefined;
}

const refuse = (reason: BackupGateReason): BackupGateResult => ({ allowed: false, reason });

export async function checkBackupBeforeMove(input: BackupGateInput): Promise<BackupGateResult> {
  if (input.port === undefined) return refuse('no-backup-check-configured');
  if (!Number.isFinite(input.maxAgeMs) || input.maxAgeMs <= 0) return refuse('invalid-max-age');

  let latest: Date | undefined;
  try {
    latest = await input.port.latestBackupAt(input.siteId);
  } catch {
    return refuse('backup-check-failed');
  }
  if (latest === undefined) return refuse('no-backup-on-record');
  if (Number.isNaN(latest.getTime())) return refuse('backup-check-failed');

  const ageMs = input.now.getTime() - latest.getTime();
  if (ageMs < 0) return refuse('backup-in-future');
  if (ageMs > input.maxAgeMs) return refuse('backup-too-old');
  return { allowed: true, latestBackupAt: latest };
}
