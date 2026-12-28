import {
  credentialProfile,
  type AllowedOperation,
  type CredentialStore,
  type GatewayRequest,
  type Refusal,
  type RefusalCode,
  type SignatureVerifier,
} from './contracts.js';
import { contentTypeOf, nameOrTypeKindReason } from './kind-refusal.js';
import { refusal } from './refusal.js';
import { guardTenant, routeRequest, type RoutedRequest } from './router.js';
import type { TenantLimits } from './limits/index.js';

/** One logged refusal. Carries no object key, bucket or request target. */
export interface RefusalLogEntry {
  readonly event: 'request-refused';
  readonly code: RefusalCode;
  readonly status: number;
  readonly method: string;
  /** The tenant's key id; absent when the request never reached a verified identity. */
  readonly keyId?: string;
  /** The tenant's opaque folder; absent until the credential was looked up. */
  readonly folder?: string;
  /** The operation named, when the request got as far as being routed. */
  readonly operation?: string;
  /** A finer reason inside the code, for the log only; never sent to the caller. */
  readonly reason?: string;
}

export interface GatewayLogger {
  refusal(entry: RefusalLogEntry): void;
}

/**
 * True when the request declares a Content-Encoding other than identity, or with
 * `anyEncoding` false, other than identity or gzip. Every header line and every
 * comma-separated token is checked, so a second line or a list cannot hide an encoding
 * behind a leading identity. Empty tokens and identity, in any letter case, are absent.
 */
function declaresContentEncoding(
  headers: GatewayRequest['headers'],
  anyEncoding: boolean
): boolean {
  const raw = headers['content-encoding'];
  const lines: readonly string[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  return lines.some((line) =>
    line.split(',').some((token: string) => {
      const value = token.trim().toLowerCase();
      if (value === '' || value === 'identity') return false;
      return anyEncoding || value !== 'gzip';
    })
  );
}

export interface AdmitDependencies {
  readonly verifier: SignatureVerifier;
  readonly credentials: CredentialStore;
  readonly logger: GatewayLogger;
  /**
   * When given, an otherwise admitted request must also pass the tenant's
   * write switches and rate limit. It is asked last, so a refused request
   * never spends a tenant's allowance.
   */
  readonly limits?: TenantLimits;
  /**
   * True only with the picture check on. Off, admission refuses SVG and icon
   * names and types, and any content encoding the bytes check cannot read.
   */
  readonly kindGate?: boolean;
}

export type AdmitResult =
  | {
      readonly ok: true;
      readonly route: RoutedRequest;
      readonly tenant: { readonly keyId: string; readonly folder: string; readonly bucket: string };
    }
  | {
      readonly ok: false;
      readonly refusal: Refusal;
      /** Present on a rate-limited refusal: milliseconds until a retry can succeed. */
      readonly retryAfterMs?: number;
    };

/**
 * Decides whether a request may be forwarded upstream, failing closed. The
 * order is: who signed it, whether that credential is active, whether the
 * request is one of the allowed shapes, and whether it stays inside the
 * tenant's bucket and folder. Every refusal is logged with the tenant, when
 * one is known, and a verifier or store that throws is a refusal, never a pass.
 */
export async function admit(
  request: GatewayRequest,
  deps: AdmitDependencies
): Promise<AdmitResult> {
  const method = request.method;
  const refuse = (
    code: RefusalCode,
    context: {
      keyId?: string;
      folder?: string;
      operation?: AllowedOperation;
      reason?: string;
    } = {},
    retryAfterMs?: number
  ): AdmitResult => {
    const r = refusal(code);
    deps.logger.refusal({
      event: 'request-refused',
      code,
      status: r.status,
      method,
      ...(context.keyId === undefined ? {} : { keyId: context.keyId }),
      ...(context.folder === undefined ? {} : { folder: context.folder }),
      ...(context.operation === undefined ? {} : { operation: context.operation }),
      ...(context.reason === undefined ? {} : { reason: context.reason }),
    });
    return retryAfterMs === undefined
      ? { ok: false, refusal: r }
      : { ok: false, refusal: r, retryAfterMs };
  };

  let keyId: string;
  try {
    const verified = await deps.verifier.verify(request);
    if (verified.ok !== true) return refuse(verified.refusal.code);
    if (typeof verified.keyId !== 'string' || verified.keyId === '')
      return refuse('internal-error');
    keyId = verified.keyId;
  } catch {
    return refuse('internal-error');
  }

  let credential;
  try {
    credential = await deps.credentials.lookup(keyId);
  } catch {
    return refuse('internal-error', { keyId });
  }
  // An unknown key id answers exactly as a bad signature does, so a caller
  // cannot probe which key ids exist.
  if (credential === undefined) return refuse('signature-refused', { keyId });
  const folder = credential.folder;
  if (credential.state !== 'active') return refuse('credential-not-active', { keyId, folder });
  // The media listener admits media credentials only: a state credential can
  // delete a lock object, and must never reach the path that refuses delete.
  if (credentialProfile(credential) !== 'media') {
    return refuse('profile-not-allowed', { keyId, folder });
  }

  const routed = routeRequest(request);
  if (!routed.ok) return refuse(routed.refusal.code, { keyId, folder });

  if (MULTIPART_OPERATIONS.has(routed.route.operation)) {
    return refuse('multipart-not-allowed', {
      keyId,
      folder,
      operation: routed.route.operation,
    });
  }

  const denied = guardTenant(routed.route, credential);
  if (denied !== undefined) {
    return refuse(denied.code, { keyId, folder, operation: routed.route.operation });
  }

  // An SVG or icon upload is refused on every plan by its name or declared type,
  // before any body is read. A content encoding is refused by its header too: with
  // the picture check on, any encoding; off, every encoding but gzip, which the
  // bytes check reads (an svg inside it is refused there).
  if (routed.route.operation === 'PutObject') {
    if (declaresContentEncoding(request.headers, deps.kindGate === true)) {
      return refuse('file-kind-refused', {
        keyId,
        folder,
        operation: routed.route.operation,
        reason: 'content-encoding',
      });
    }
    const kindReason = nameOrTypeKindReason({
      name: routed.route.key,
      contentType: contentTypeOf(request.headers),
    });
    if (kindReason !== undefined) {
      return refuse('file-kind-refused', {
        keyId,
        folder,
        operation: routed.route.operation,
        reason: kindReason,
      });
    }
  }

  if (deps.limits !== undefined) {
    const context = { keyId, folder, operation: routed.route.operation };
    try {
      const decision = deps.limits.check({ keyId, operation: routed.route.operation });
      if (!decision.ok) return refuse(decision.refusal.code, context, decision.retryAfterMs);
    } catch {
      return refuse('internal-error', context);
    }
  }

  return { ok: true, route: routed.route, tenant: { keyId, folder, bucket: credential.bucket } };
}

/** The four multipart calls: refused at admission, before any body is read or anything is sent upstream. */
const MULTIPART_OPERATIONS: ReadonlySet<AllowedOperation> = new Set([
  'CreateMultipartUpload',
  'UploadPart',
  'CompleteMultipartUpload',
  'AbortMultipartUpload',
]);
