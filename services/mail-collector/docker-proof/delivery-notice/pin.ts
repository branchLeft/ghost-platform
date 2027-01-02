/**
 * Trust for the proof's own connections to the Stalwart container. The
 * container presents a certificate the proof did not issue. The host runner
 * reads it with openssl (run.ts), and every connection here accepts exactly
 * that certificate, by its bytes. Nothing in src/ uses this.
 */
import type { PeerCertificate } from 'node:tls';

export function pemToDer(pem: string): Buffer {
  return Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
}

/** A `checkServerIdentity` that accepts only the pinned certificate's bytes. */
export function pinnedIdentityCheck(
  pem: string
): (hostname: string, cert: PeerCertificate) => Error | undefined {
  const pinned = pemToDer(pem);
  return (_hostname, cert) =>
    cert.raw && Buffer.compare(cert.raw, pinned) === 0
      ? undefined
      : new Error('the certificate is not the pinned one');
}
