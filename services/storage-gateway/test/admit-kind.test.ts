import { describe, expect, it } from 'vitest';
import type {
  CredentialRecord,
  CredentialStore,
  GatewayRequest,
  SignatureVerifier,
} from '../src/contracts.js';
import { admit, type RefusalLogEntry } from '../src/admit.js';

const BUCKET = 'shard-one-bucket';
const FOLDER = 'k7f3q9x2m1';
const KEY_ID = 'tenant-key-1';
const RECORD = {
  folder: FOLDER,
  bucket: BUCKET,
  state: 'active',
  createdAt: '2026-10-06T00:00:00Z',
} as const satisfies Partial<CredentialRecord>;

function run(request: GatewayRequest, kindGate = true) {
  const logged: RefusalLogEntry[] = [];
  const credentials: CredentialStore = {
    lookup: async (keyId) => (keyId === KEY_ID ? (RECORD as CredentialRecord) : undefined),
  };
  const verifier: SignatureVerifier = { verify: async () => ({ ok: true, keyId: KEY_ID }) };
  return admit(request, {
    verifier,
    credentials,
    logger: { refusal: (e) => logged.push(e) },
    kindGate,
  }).then((result) => ({ result, logged }));
}

const put = (key: string, headers: GatewayRequest['headers'] = {}): GatewayRequest => ({
  method: 'PUT',
  rawTarget: `/${BUCKET}/${FOLDER}/${key}`,
  headers,
});

describe('admit refuses an svg or icon upload at admission, before any body is read', () => {
  it('refuses by name', async () => {
    const { result, logged } = await run(put('logo.SVG'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('file-kind-refused');
    expect(logged[0]?.reason).toBe('name');
  });

  it('refuses by declared type, whatever the name', async () => {
    const { result, logged } = await run(put('photo.png', { 'content-type': ['image/svg+xml'] }));
    expect(result.ok).toBe(false);
    expect(logged[0]?.reason).toBe('type');
  });

  it('admits a PNG name with a PNG type', async () => {
    const { result } = await run(put('photo.png', { 'content-type': ['image/png'] }));
    expect(result.ok).toBe(true);
  });
});

describe('admit with the picture check off is what main does: no kind refusal at all', () => {
  it('admits an svg by name', async () => {
    const { result, logged } = await run(put('logo.svg'), false);
    expect(result.ok).toBe(true);
    expect(logged).toHaveLength(0);
  });

  it('admits an icon favicon by name and by type', async () => {
    expect((await run(put('favicon.ico'), false)).result.ok).toBe(true);
    expect((await run(put('x.bin', { 'content-type': ['image/x-icon'] }), false)).result.ok).toBe(
      true
    );
  });

  it('admits a gzip-encoded upload, which main also admits', async () => {
    const { result } = await run(put('x.bin', { 'content-encoding': ['gzip'] }), false);
    expect(result.ok).toBe(true);
  });
});

describe('admit refuses an upload that declares a content encoding, with the check on', () => {
  it('refuses a gzipped jpeg sent as a generic name', async () => {
    const { result, logged } = await run(put('x.bin', { 'content-encoding': ['gzip'] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('file-kind-refused');
    expect(logged[0]?.reason).toBe('content-encoding');
  });

  it('admits an upload with identity or no content encoding', async () => {
    expect((await run(put('photo.jpg', { 'content-encoding': ['identity'] }))).result.ok).toBe(
      true
    );
    expect((await run(put('photo.jpg'))).result.ok).toBe(true);
  });
});
