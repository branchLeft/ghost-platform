import { TrustedFileError, readTrustedJson } from './trustedFile.js';
import {
  ALL_APPROVAL_SCOPES,
  type ApprovalLedger,
  type MediaMode,
  type RecordedApproval,
  type RegisterEntry,
  type TenantRegisterReader,
} from './ports.js';

/**
 * The approval ledger and the tenant register as files the owner's tooling
 * writes. They stand in for the console and the portal register, whose real
 * adapters are separate work: the controller sees only the narrow shape it
 * needs. Both read the file again on every call, so an approval withdrawn
 * between two steps is seen at the next check. Anything unreadable, malformed
 * or ambiguous (the same id twice) throws, and a throw stops the run.
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function listAt(path: string, doc: unknown, field: string): readonly unknown[] {
  if (!isRecord(doc) || !Array.isArray(doc[field])) {
    throw new TrustedFileError(path, `it has no "${field}" list`);
  }
  return doc[field] as readonly unknown[];
}

function asApproval(path: string, raw: unknown): RecordedApproval {
  if (
    !isRecord(raw) ||
    !isText(raw['approvalId']) ||
    !isText(raw['tenantId']) ||
    !isText(raw['approvedAt']) ||
    !Array.isArray(raw['scopes']) ||
    !raw['scopes'].every((s) => (ALL_APPROVAL_SCOPES as readonly unknown[]).includes(s))
  ) {
    throw new TrustedFileError(path, 'an approval in it is malformed');
  }
  return {
    approvalId: raw['approvalId'],
    tenantId: raw['tenantId'],
    approvedAt: raw['approvedAt'],
    scopes: raw['scopes'] as RecordedApproval['scopes'],
  };
}

function asEntry(path: string, raw: unknown): RegisterEntry {
  if (
    !isRecord(raw) ||
    !isText(raw['tenantId']) ||
    typeof raw['mediaFolder'] !== 'string' ||
    typeof raw['stateFolder'] !== 'string' ||
    typeof raw['mediaBucket'] !== 'string' ||
    typeof raw['appHostSlot'] !== 'string' ||
    (raw['appHostPort'] !== undefined && typeof raw['appHostPort'] !== 'number') ||
    (raw['appHostUid'] !== undefined && typeof raw['appHostUid'] !== 'number') ||
    !Array.isArray(raw['hostnames']) ||
    !raw['hostnames'].every((h) => typeof h === 'string') ||
    (raw['mail'] !== undefined && typeof raw['mail'] !== 'boolean') ||
    (raw['backups'] !== undefined && typeof raw['backups'] !== 'boolean') ||
    (raw['mediaMode'] !== undefined && typeof raw['mediaMode'] !== 'string') ||
    (raw['imageDigest'] !== undefined && typeof raw['imageDigest'] !== 'string') ||
    (raw['slug'] !== undefined && typeof raw['slug'] !== 'string')
  ) {
    throw new TrustedFileError(path, 'a register entry in it is malformed');
  }
  return {
    tenantId: raw['tenantId'],
    mediaFolder: raw['mediaFolder'],
    stateFolder: raw['stateFolder'],
    mediaBucket: raw['mediaBucket'],
    appHostSlot: raw['appHostSlot'],
    // The file still holds the numbers its earlier runs were planned with; they only let such a run be
    // recognised. A file naming one and not the other holds no pair, so none is read.
    ...(typeof raw['appHostPort'] === 'number' &&
      typeof raw['appHostUid'] === 'number' && {
        legacyPlacement: { port: raw['appHostPort'], uid: raw['appHostUid'] },
      }),
    hostnames: raw['hostnames'] as readonly string[],
    ...(raw['mail'] !== undefined && { mail: raw['mail'] }),
    ...(raw['backups'] !== undefined && { backups: raw['backups'] }),
    // The value is checked by `invalidFields`, which names the field rather than refusing the file.
    ...(raw['mediaMode'] !== undefined && { mediaMode: raw['mediaMode'] as MediaMode }),
    ...(raw['imageDigest'] !== undefined && { imageDigest: raw['imageDigest'] }),
    // The value is checked by `invalidFields`, which names the field rather than refusing the file.
    ...(raw['slug'] !== undefined && { slug: raw['slug'] }),
  };
}

export class FileApprovalLedger implements ApprovalLedger {
  constructor(private readonly path: string) {}

  async find(approvalId: string): Promise<RecordedApproval | undefined> {
    const all = listAt(this.path, await readTrustedJson(this.path), 'approvals').map((a) =>
      asApproval(this.path, a)
    );
    const matches = all.filter((a) => a.approvalId === approvalId);
    if (matches.length > 1) throw new TrustedFileError(this.path, 'an approval id appears twice');
    return matches[0];
  }

  /** Every approval in the file, for the read-only plan mode. Nothing is written. */
  async list(): Promise<RecordedApproval[]> {
    return listAt(this.path, await readTrustedJson(this.path), 'approvals').map((a) =>
      asApproval(this.path, a)
    );
  }
}

export class FileRegisterReader implements TenantRegisterReader {
  constructor(private readonly path: string) {}

  async read(tenantId: string): Promise<RegisterEntry | undefined> {
    const all = listAt(this.path, await readTrustedJson(this.path), 'entries').map((e) =>
      asEntry(this.path, e)
    );
    const matches = all.filter((e) => e.tenantId === tenantId);
    if (matches.length > 1) throw new TrustedFileError(this.path, 'a tenant appears twice');
    return matches[0];
  }

  /** The file register holds no tier, so no tenant in it is paid: the rollout moves none unless `sites` is written. */
  async paidSlugs(): Promise<string[]> {
    return [];
  }

  /** Every entry in the file, for the read-only plan mode. Nothing is written. */
  async list(): Promise<RegisterEntry[]> {
    return listAt(this.path, await readTrustedJson(this.path), 'entries').map((e) =>
      asEntry(this.path, e)
    );
  }
}
