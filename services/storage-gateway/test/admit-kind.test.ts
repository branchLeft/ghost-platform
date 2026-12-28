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

describe('admit with the picture check off still refuses an svg or icon by name and type', () => {
  it('refuses an svg by name', async () => {
    const { result, logged } = await run(put('logo.svg'), false);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('file-kind-refused');
    expect(logged[0]?.reason).toBe('name');
  });

  it('refuses an icon favicon by name and by type', async () => {
    expect((await run(put('favicon.ico'), false)).result.ok).toBe(false);
    const byType = await run(put('x.bin', { 'content-type': ['image/x-icon'] }), false);
    expect(byType.result.ok).toBe(false);
    expect(byType.logged[0]?.reason).toBe('type');
  });

  it('admits a PNG name with a PNG type', async () => {
    expect((await run(put('photo.png', { 'content-type': ['image/png'] }), false)).result.ok).toBe(
      true
    );
  });

  it('admits a gzip-encoded upload, which main also admits', async () => {
    const { result } = await run(put('x.bin', { 'content-encoding': ['gzip'] }), false);
    expect(result.ok).toBe(true);
  });

  it('refuses a content encoding the bytes check cannot read, since the body may be an svg', async () => {
    const { result, logged } = await run(put('photo.jpg', { 'content-encoding': ['br'] }), false);
    expect(result.ok).toBe(false);
    expect(logged[0]?.reason).toBe('content-encoding');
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

  it('refuses when a later header line names an encoding after identity', async () => {
    const { result, logged } = await run(
      put('photo.jpg', { 'content-encoding': ['identity', 'br'] })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('file-kind-refused');
    expect(logged[0]?.reason).toBe('content-encoding');
  });

  it('refuses when an earlier header line names an encoding before identity', async () => {
    const { result } = await run(put('photo.jpg', { 'content-encoding': ['gzip', 'identity'] }));
    expect(result.ok).toBe(false);
  });

  it('refuses when a comma-separated list names an encoding beside identity', async () => {
    expect((await run(put('photo.jpg', { 'content-encoding': 'identity, br' }))).result.ok).toBe(
      false
    );
    expect(
      (await run(put('photo.jpg', { 'content-encoding': [' IDENTITY , Gzip '] }))).result.ok
    ).toBe(false);
  });

  it('admits when every line and every comma-separated token is identity in any case', async () => {
    expect(
      (await run(put('photo.jpg', { 'content-encoding': ['identity', 'IDENTITY'] }))).result.ok
    ).toBe(true);
    expect(
      (await run(put('photo.jpg', { 'content-encoding': 'identity, Identity ,identity' }))).result
        .ok
    ).toBe(true);
  });

  it('with the picture check off, a brotli encoding is refused: its bytes cannot be read', async () => {
    const { result, logged } = await run(
      put('photo.jpg', { 'content-encoding': ['identity', 'br'] }),
      false
    );
    expect(result.ok).toBe(false);
    expect(logged[0]?.reason).toBe('content-encoding');
  });
});
