import { generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  ENVELOPE_FORMAT,
  RECORD_PREFIX,
  TENANT_IMAGE,
  encodePayload,
  keyIdOf,
  recordObjectKey,
} from '../../src/releaseRecord.js';
import type { ReleaseRecord } from '../../src/releaseRecord.js';

export interface TestSigner {
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
}

export function makeSigner(): TestSigner {
  const pair = generateKeyPairSync('ed25519');
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

export function recordFor(
  version: string,
  acceptedAt: string,
  digestHex = 'a'.repeat(64)
): ReleaseRecord {
  return {
    schema: 'release-record/v1',
    ghostVersion: version,
    images: { [TENANT_IMAGE]: `sha256:${digestHex}` },
    releaseNotesUrl: 'https://example.invalid/notes',
    acceptedAt,
  };
}

/** Signs a payload exactly as the writer does: label, length, payload. */
export function envelopeOf(
  signer: TestSigner,
  payload: Buffer,
  options: { format?: string; signature?: Buffer } = {}
): string {
  const label = Buffer.from(`${ENVELOPE_FORMAT}\n${payload.length}\n`, 'utf8');
  const signature =
    options.signature ?? sign(null, Buffer.concat([label, payload]), signer.privateKey);
  return JSON.stringify({
    format: options.format ?? ENVELOPE_FORMAT,
    keyId: keyIdOf(signer.publicKey),
    payload: payload.toString('base64'),
    signature: signature.toString('base64'),
  });
}

export function signedRecord(
  signer: TestSigner,
  record: ReleaseRecord
): { key: string; bytes: Buffer } {
  return {
    key: `${RECORD_PREFIX}${recordObjectKey(record).slice(RECORD_PREFIX.length)}`,
    bytes: Buffer.from(envelopeOf(signer, encodePayload(record)), 'utf8'),
  };
}
