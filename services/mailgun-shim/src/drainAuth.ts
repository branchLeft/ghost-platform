import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const BEARER_PREFIX = 'Bearer ';

function parseBearerToken(header: string | undefined): string | null {
  if (!header || !header.startsWith(BEARER_PREFIX)) {
    return null;
  }
  return header.slice(BEARER_PREFIX.length);
}

/**
 * What a presented token is checked against: the raw token, as with
 * SHIM_DRAIN_TOKEN, or the token's SHA-256 digest as lowercase hex, as with
 * SHIM_DRAIN_TOKEN_SHA256. The host then never holds the token itself.
 */
export type DrainTokenCheck = string | { readonly sha256: string };

function digestOf(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function expectedDigest(expected: DrainTokenCheck): Buffer {
  return typeof expected === 'string' ? digestOf(expected) : Buffer.from(expected.sha256, 'hex');
}

/**
 * Fixed-length digest comparison rather than comparing the raw tokens: the
 * drain endpoint hands out queued mail, so a timing side-channel on the
 * token itself (distinguishable by response latency across many requests)
 * is exactly the class of leak that matters here. Both sides are digested
 * first, so the digests are the same length, and timingSafeEqual never
 * throws on a length mismatch, which a length guard on the raw tokens would
 * itself leak. A hash in SHIM_DRAIN_TOKEN_SHA256 is compared the same way,
 * as a digest, never as text.
 */
function constantTimeEquals(presented: string, expected: DrainTokenCheck): boolean {
  const expectedBytes = expectedDigest(expected);
  return expectedBytes.length === 32 && timingSafeEqual(digestOf(presented), expectedBytes);
}

/**
 * The drain endpoint's only credential: one shared bearer token, because
 * the drainer is the one caller this host expects, not a tenant.
 * See drainAuth.md#requiredraintoken.
 */
export function requireDrainToken(expectedToken: DrainTokenCheck) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const presented = parseBearerToken(req.headers.authorization);
    if (!presented || !constantTimeEquals(presented, expectedToken)) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }
    next();
  };
}
