import { isAbsolute } from 'node:path';

/**
 * The `storageGateway` section: where the controller reaches the storage gateway's admin interface,
 * the CA that interface's certificate is checked against, the controller's own Ed25519 key that
 * signs its requests, and the upload ceiling each mint carries. Absent, the `storage-gateway` entry
 * point is what it was: the configured program, or a refusal.
 */
export interface StorageGatewayConfig {
  /** The admin interface's origin, `https://host[:port]`. No path, query, fragment or user. */
  readonly adminUrl: string;
  /** An absolute path to the CA certificate (PEM) the admin interface's certificate must chain to. */
  readonly caFile: string;
  /** An absolute path to the controller's Ed25519 private key (PEM, PKCS#8). Read by path at each use. */
  readonly keyFile: string;
  /** The upload ceiling every mint carries, in MiB. A whole number from 1 to the gateway's bound. */
  readonly uploadCeilingMib: number;
}

/**
 * render-core's `DEFAULT_UPLOAD_CEILING_MIB`, the largest file a site sends whole. Copied, because this
 * package cannot import render-core at run time. A higher ceiling lets a site split an allowed file, which
 * the gateway then refuses.
 */
export const DEFAULT_UPLOAD_CEILING_MIB = 128;

const KEYS = ['adminUrl', 'caFile', 'keyFile', 'uploadCeilingMib'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isAbsolutePath = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && !v.includes('\0') && isAbsolute(v);

/** The origin of an https address with nothing after it; anything else is named, not guessed at. */
function parseAdminUrl(raw: unknown, problems: string[]): string | undefined {
  if (typeof raw !== 'string' || raw === '') {
    problems.push('storageGateway.adminUrl is not text');
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('storageGateway.adminUrl is not a URL');
    return undefined;
  }
  if (url.protocol !== 'https:') {
    problems.push('storageGateway.adminUrl is not https');
    return undefined;
  }
  if (url.username !== '' || url.password !== '') {
    problems.push('storageGateway.adminUrl carries a user name or password');
    return undefined;
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    problems.push('storageGateway.adminUrl has a path, query or fragment; give the origin only');
    return undefined;
  }
  return url.origin;
}

/** Refuses anything it does not know, by name; one problem per field, so a fix is one edit. */
export function parseStorageGatewayConfig(
  value: unknown,
  problems: string[]
): StorageGatewayConfig | undefined {
  if (!isRecord(value)) {
    problems.push('storageGateway is not an object');
    return undefined;
  }
  const unknown = Object.keys(value).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    problems.push(`storageGateway has unknown keys: ${unknown.join(', ')}`);
  }
  const before = problems.length;
  const adminUrl = parseAdminUrl(value['adminUrl'], problems);
  if (!isAbsolutePath(value['caFile']))
    problems.push('storageGateway.caFile is not an absolute path');
  if (!isAbsolutePath(value['keyFile']))
    problems.push('storageGateway.keyFile is not an absolute path');
  const ceiling = value['uploadCeilingMib'];
  if (typeof ceiling !== 'number' || !Number.isInteger(ceiling) || ceiling < 1) {
    problems.push('storageGateway.uploadCeilingMib is not a whole number of MiB from 1 up');
  } else if (ceiling > DEFAULT_UPLOAD_CEILING_MIB) {
    problems.push(
      'storageGateway.uploadCeilingMib is above DEFAULT_UPLOAD_CEILING_MIB: a site would split a file the gateway refuses'
    );
  }
  if (problems.length > before || adminUrl === undefined) return undefined;
  return {
    adminUrl,
    caFile: value['caFile'] as string,
    keyFile: value['keyFile'] as string,
    uploadCeilingMib: ceiling as number,
  };
}
