import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AppHostClaims } from './edgeEntryHost.js';
import type { StateStore } from './executePorts.js';
import { APPROVAL_SCOPES, type ApprovalLedger, type TenantRegisterReader } from './ports.js';

/**
 * What a finished run leaves for the portal's register: for each tenant whose onboarding run is
 * complete, the slot's name and the uid and port its app host claimed for it, read from the host
 * itself. The controller only writes this file. It holds no database login and no route to one:
 * a root program on the control host reads the file and hands it to the portal's own recorder
 * (`portal/apps/src/placement`), which decides whether anything is written.
 *
 * The file is data and only data. It names no path, command or address; every field is a name or
 * a whole number, and the recorder checks each again against its own rules. A tenant it leaves out
 * is never removed from the register by that: the recorder only fills what is empty.
 */

export const PLACEMENT_REPORT_VERSION = 1;
export const PLACEMENT_REPORT_FILE = 'placement.json';
/** The most tenants one report holds, so its size has a bound the reader can check before parsing. */
export const MAX_REPORT_TENANTS = 200;
const TEMP_MARK = '.tmp-';
const STALE_TEMP_MS = 60 * 60 * 1000;

export interface PlacementEntry {
  readonly tenantId: string;
  readonly slot: string;
  readonly port: number;
  readonly uid: number;
}

export interface PlacementReport {
  readonly version: typeof PLACEMENT_REPORT_VERSION;
  readonly tenants: readonly PlacementEntry[];
}

export interface PlacementReportInputs {
  readonly state: StateStore;
  readonly approvals: ApprovalLedger;
  readonly register: TenantRegisterReader;
  /** Reads a slot's claim from its host: the `status` verb and nothing else. */
  readonly claims: AppHostClaims;
}

export interface PlacementReportResult {
  readonly report: PlacementReport;
  /** Tenants whose run is complete but whose claim could not be read this time. */
  readonly unread: number;
}

/**
 * The tenants whose onboarding run is recorded complete, with the host's own claim for each. A
 * tenant that has none on the host (never claimed, or since removed) is left out; one whose host
 * could not be asked is counted as unread, and the report holds the rest. Reads and asks only.
 */
export async function buildPlacementReport(
  inputs: PlacementReportInputs
): Promise<PlacementReportResult> {
  const history = await inputs.state.readAll();
  const finished: string[] = [];
  for (const record of history) {
    if (record.event === 'run-complete' && !finished.includes(record.approvalId)) {
      finished.push(record.approvalId);
    }
  }

  const seen = new Set<string>();
  const tenants: PlacementEntry[] = [];
  let unread = 0;
  for (const approvalId of finished) {
    const approval = await inputs.approvals.find(approvalId);
    // Only an onboarding approval says a tenant was set up; a departure's run-complete says the opposite.
    if (
      approval === undefined ||
      approval.approvalId !== approvalId ||
      !APPROVAL_SCOPES.every((s) => approval.scopes.includes(s)) ||
      approval.scopes.length !== APPROVAL_SCOPES.length ||
      seen.has(approval.tenantId)
    ) {
      continue;
    }
    seen.add(approval.tenantId);
    const entry = await inputs.register.read(approval.tenantId);
    if (entry === undefined || entry.tenantId !== approval.tenantId) continue;
    let claim;
    try {
      claim = await inputs.claims.claimOf(entry.appHostSlot);
    } catch {
      unread += 1;
      continue;
    }
    if (claim === null) continue;
    tenants.push({
      tenantId: entry.tenantId,
      slot: entry.appHostSlot,
      port: claim.portA,
      uid: claim.uid,
    });
  }
  if (tenants.length > MAX_REPORT_TENANTS) {
    throw new Error('more tenants than one placement report holds');
  }
  return { report: { version: PLACEMENT_REPORT_VERSION, tenants }, unread };
}

/** The report as the bytes written: one JSON object and a newline, the same every time for the same facts. */
export const reportText = (report: PlacementReport): string => `${JSON.stringify(report)}\n`;

/**
 * Writes the report where the root program reads it: a file in the controller's own state
 * directory, mode 0600, replaced whole by a rename so a reader sees the old file or the new one and
 * never half of either. A run killed before the rename leaves the old file in place and a temporary
 * file beside it, which a later run removes once it is an hour old. A file that already holds these
 * exact bytes is not rewritten, so a watcher that fires on a change does not fire for nothing.
 *
 * Returns whether the file was written.
 */
export async function writePlacementReport(path: string, text: string): Promise<boolean> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await removeStaleTemporaries(dir, path);
  try {
    if ((await readFile(path, 'utf8')) === text) return false;
  } catch {
    // Absent or unreadable: written below.
  }
  const temporary = `${path}${TEMP_MARK}${randomBytes(8).toString('hex')}`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  );
  try {
    await file.write(text);
    await file.sync();
  } catch (e) {
    await file.close();
    await unlink(temporary).catch(() => undefined);
    throw e;
  }
  await file.close();
  try {
    await rename(temporary, path);
  } catch (e) {
    await unlink(temporary).catch(() => undefined);
    throw e;
  }
  const directory = await open(dir, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return true;
}

async function removeStaleTemporaries(dir: string, path: string): Promise<void> {
  const prefix = `${path.slice(dir.length + 1)}${TEMP_MARK}`;
  for (const name of await readdir(dir)) {
    if (!name.startsWith(prefix)) continue;
    const full = join(dir, name);
    const info = await stat(full).catch(() => undefined);
    if (info !== undefined && Date.now() - info.mtimeMs > STALE_TEMP_MS) {
      await unlink(full).catch(() => undefined);
    }
  }
}
