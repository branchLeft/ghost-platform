import { isIPv4 } from 'node:net';
import type { Health } from './ringController.js';

/**
 * The controller's `health()` and `reportedErrors()` probes, read from the
 * host-side probe reader: one `GET /v1/sites/<uid>` per call, at one address
 * per host. Any answer that is not a clean, exactly-typed reading throws, and
 * a throw is a hold (`probe-failed`). Nothing here returns an empty list to
 * mean "could not tell".
 */

/** Where a tenant's site lives: the host it runs on and its Compose uid. */
export interface ProbeLocation {
  readonly host: string;
  readonly uid: number;
}

/** The part of a fetch response the probes read. */
export interface ProbeResponse {
  readonly status: number;
  text(): Promise<string>;
}

/** The injected request. The caller's implementation must not follow redirects. */
export type ProbeFetch = (
  url: string,
  init: { readonly method: 'GET'; readonly redirect: 'manual' }
) => Promise<ProbeResponse>;

export interface SiteProbesConfig {
  /** Throws when the tenant is unknown. */
  readonly locate: (tenantId: string) => ProbeLocation;
  /** Host name to its private IPv4 address in the estate subnet. */
  readonly addresses: ReadonlyMap<string, string>;
  /** The reader's fixed port. */
  readonly port: number;
  readonly fetch: ProbeFetch;
}

export interface SiteProbes {
  health(tenantId: string): Promise<Health>;
  reportedErrors(tenantId: string, sinceMs: number): Promise<readonly string[]>;
}

/** The text of each entry in a reported-errors list; the reader reports a count, not the lines. */
export const REPORTED_ERROR_ENTRY = 'reported error';

/** A probe answer that is not a clean reading. The controller reads it as a hold. */
export class ProbeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeRefusedError';
  }
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

export function createSiteProbes(config: SiteProbesConfig): SiteProbes {
  return {
    health: (tenantId) => health(config, tenantId),
    reportedErrors: (tenantId, sinceMs) => reportedErrors(config, tenantId, sinceMs),
  };
}

async function health(config: SiteProbesConfig, tenantId: string): Promise<Health> {
  const body = await readSite(config, tenantId, '');
  const healthy = body.healthy;
  if (typeof healthy !== 'boolean') {
    throw new ProbeRefusedError('probe: healthy is not a boolean');
  }
  // A null digest means the image is not digest-pinned, so the release cannot be matched.
  const digest = body.digest;
  if (typeof digest !== 'string' || !SHA256_DIGEST.test(digest)) {
    throw new ProbeRefusedError('probe: digest is not a sha256 digest');
  }
  return { healthy, reportedDigest: digest };
}

async function reportedErrors(
  config: SiteProbesConfig,
  tenantId: string,
  sinceMs: number
): Promise<readonly string[]> {
  if (!Number.isFinite(sinceMs) || sinceMs < 0) {
    throw new RangeError('probe: sinceMs must be a finite, non-negative number');
  }
  const sinceSeconds = Math.floor(sinceMs / 1000);
  const body = await readSite(config, tenantId, `?since=${sinceSeconds}`);
  const errors = body.errors;
  if (typeof errors !== 'object' || errors === null) {
    throw new ProbeRefusedError('probe: errors is missing');
  }
  const available = (errors as Record<string, unknown>).available;
  if (available !== true) {
    throw new ProbeRefusedError('probe: error count is not available');
  }
  const count = (errors as Record<string, unknown>).count;
  const since = (errors as Record<string, unknown>).since;
  if (!Number.isSafeInteger(count) || (count as number) < 0) {
    throw new ProbeRefusedError('probe: error count is not a non-negative integer');
  }
  // The reader covers errors from `since` on; the window asked starts at sinceSeconds.
  if (!Number.isSafeInteger(since) || (since as number) > sinceSeconds) {
    throw new ProbeRefusedError('probe: error source does not cover the window asked');
  }
  return Array.from({ length: count as number }, () => REPORTED_ERROR_ENTRY);
}

/** One `GET /v1/sites/<uid>`: exactly 200, a JSON object, and the uid asked. */
async function readSite(
  config: SiteProbesConfig,
  tenantId: string,
  query: string
): Promise<Record<string, unknown>> {
  const location = config.locate(tenantId);
  if (!Number.isSafeInteger(location.uid) || location.uid <= 0) {
    throw new ProbeRefusedError('probe: uid is not a positive integer');
  }
  const address = config.addresses.get(location.host);
  if (address === undefined || !isIPv4(address)) {
    throw new ProbeRefusedError('probe: host has no IPv4 address');
  }
  const url = `http://${address}:${config.port}/v1/sites/${location.uid}${query}`;
  const response = await config.fetch(url, { method: 'GET', redirect: 'manual' });
  if (response.status !== 200) {
    throw new ProbeRefusedError(`probe: reader answered ${response.status}`);
  }
  const parsed: unknown = JSON.parse(await response.text());
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProbeRefusedError('probe: body is not a JSON object');
  }
  const body = parsed as Record<string, unknown>;
  if (body.uid !== location.uid) {
    throw new ProbeRefusedError('probe: reader answered for another uid');
  }
  return body;
}
