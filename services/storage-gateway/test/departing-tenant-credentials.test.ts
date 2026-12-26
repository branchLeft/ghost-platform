import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { admit, type RefusalLogEntry } from '../src/admit.js';
import { MasterSecret } from '../src/credentials/masterSecret.js';
import { deriveTenantSecret } from '../src/credentials/derive.js';
import { createSigningSecretSource } from '../src/credentials/secretSource.js';
import { SqliteCredentialStore } from '../src/credentials/store.js';
import { SigV4Verifier } from '../src/sigv4-verifier.js';
import { referenceSign, sha256Hex, type SignSpec } from './support/reference-signer.js';

// A departing tenant and a second tenant on the same gateway, each with one
// active credential over its own folder in the same bucket.
const BUCKET = 'shard-one';
const REGION = 'nbg1';
const HOST = 'storage-gateway.internal:8443';
const BODY = 'PICTURE_BYTES_PLACEHOLDER';
const NOW = new Date('2026-10-06T09:30:15Z');
const DISABLED_AT = '2026-10-08T00:00:00.000Z';
const MASTER = MasterSecret.fromBytes(Buffer.alloc(32, 0x42));

const DEPARTING = { keyId: 'GWDEPARTING0000000000001', folder: 'dep0dep0dep0dep0dep0' };
const SECOND = { keyId: 'GWSECONDTENANT00000000002', folder: 'sec1sec1sec1sec1sec1' };

const putSpec = (folder: string): SignSpec => ({
  method: 'PUT',
  path: `/${BUCKET}/${folder}/photo.png`,
  query: { 'x-id': 'PutObject' },
  headers: {
    host: HOST,
    'content-type': 'image/png',
    'content-length': String(BODY.length),
    'x-amz-checksum-crc32': 'NSRBwg==',
    'x-amz-sdk-checksum-algorithm': 'CRC32',
  },
  body: BODY,
  payloadHash: sha256Hex(BODY),
});

/** Signs a PUT into `folder` with the key's own derived secret, as the tenant's client would. */
async function signedPut(keyId: string, folder: string) {
  const identity = {
    keyId,
    secret: deriveTenantSecret(MASTER, keyId),
    region: REGION,
    signingDate: NOW,
  };
  return (await referenceSign(putSpec(folder), identity)).request;
}

describe('a departing tenant\'s gateway credentials', () => {
  let dir: string;
  let store: SqliteCredentialStore;
  let logged: RefusalLogEntry[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gw-departing-'));
    store = SqliteCredentialStore.open(join(dir, 'credentials.sqlite'));
    for (const tenant of [DEPARTING, SECOND]) {
      const inserted = store.insert({
        keyId: tenant.keyId,
        folder: tenant.folder,
        bucket: BUCKET,
        profile: 'media',
        createdAt: '2026-10-06T00:00:00.000Z',
      });
      expect(inserted).not.toBe('unknown');
    }
    logged = [];
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // The real chain Ghost's uploads pass through: the signature check reads the
  // store's active credentials, then admission checks the folder and the shape.
  const deps = () => ({
    verifier: new SigV4Verifier({
      region: REGION,
      secrets: createSigningSecretSource(store, MASTER),
      now: () => NOW.getTime(),
    }),
    credentials: store,
    logger: { refusal: (entry: RefusalLogEntry) => logged.push(entry) },
  });

  it('admits both tenants before the departing one is disabled', async () => {
    expect((await admit(await signedPut(DEPARTING.keyId, DEPARTING.folder), deps())).ok).toBe(true);
    expect((await admit(await signedPut(SECOND.keyId, SECOND.folder), deps())).ok).toBe(true);
  });

  it('refuses the departing tenant\'s credential once its folder is disabled, and keeps the second tenant\'s working', async () => {
    const departingRequest = await signedPut(DEPARTING.keyId, DEPARTING.folder);
    const secondRequest = await signedPut(SECOND.keyId, SECOND.folder);

    expect(store.disableFolder(DEPARTING.folder, DISABLED_AT)).toBe(1);

    const refused = await admit(departingRequest, deps());
    expect(refused.ok).toBe(false);
    expect(logged).toHaveLength(1);

    // A fresh signature by the departing key is refused too: the secret is no longer issued.
    const freshDeparting = await admit(await signedPut(DEPARTING.keyId, DEPARTING.folder), deps());
    expect(freshDeparting.ok).toBe(false);

    const second = await admit(secondRequest, deps());
    expect(second).toMatchObject({
      ok: true,
      tenant: { keyId: SECOND.keyId, folder: SECOND.folder, bucket: BUCKET },
    });
    expect(store.get(SECOND.keyId)?.state).toBe('active');
  });
});
