/**
 * Trust for the proof's own connections to the Stalwart container. The
 * container presents a certificate the proof did not issue, so the proof
 * reads that certificate once and then accepts exactly that certificate, by
 * its bytes, on every later connection. Nothing in src/ uses this.
 */
import { connect, type PeerCertificate } from 'node:tls';

export function pemToDer(pem: string): Buffer {
  return Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
}

export function derToPem(der: Buffer): string {
  const body = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

/**
 * The one connection in the proof that does not check the chain: it reads the
 * presented certificate so the pin can be set from it. It sends nothing else.
 */
export function probeCertificate(host: string, port: number, servername: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername, rejectUnauthorized: false }, () => {
      const cert = socket.getPeerCertificate(true);
      socket.end();
      if (!cert.raw) {
        reject(new Error('the server presented no certificate'));
        return;
      }
      resolve(derToPem(cert.raw));
    });
    socket.once('error', reject);
  });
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
