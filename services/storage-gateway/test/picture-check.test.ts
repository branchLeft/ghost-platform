import { brotliCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { refusal } from '../src/refusal.js';
import { KIND_SNIFF_BYTES } from '../src/kind-refusal.js';
import * as bytes from './support/picture-bytes.js';
import { BUCKET, nextFolder, startRig, type HttpResult, type Rig } from './support/gateway-rig.js';

// The picture check at the storage gateway: with the switch on, an upload is
// judged from its bytes before it is sent on, and a refused one never reaches
// storage. With the switch off the request path is today's.

// With the check on, a socket path is required; nothing listens on it here, so a question gets no answer.
const ON = {
  STORAGE_GATEWAY_PICTURE_CHECK: 'true',
  STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: '/nonexistent-safety-socket/answer.sock',
  STORAGE_GATEWAY_PICTURE_READER_SOCKET: '/nonexistent-reader-socket/reader.sock',
};
const FIXED = refusal('picture-refused').message;

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.stop();
  rig = undefined;
});

async function put(
  r: Rig,
  name: string,
  body: Buffer,
  contentType: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ readonly status: number; readonly result: HttpResult }> {
  const folder = nextFolder();
  const tenant = await r.mint(folder, 16);
  const result = await r.s3(tenant, {
    method: 'PUT',
    path: `/${BUCKET}/${folder}/${name}`,
    headers: { 'content-type': contentType, ...extraHeaders },
    body,
  });
  return { status: result.status, result };
}

function storedPuts(r: Rig): number {
  return r.upstream.seen.filter((s) => s.method === 'PUT').length;
}

// Stand-ins for the picture reader and the prints check: a picture that the check calls clean is stored.
const CLEAN_PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const CHECKED = {
  reader: async () => ({ kind: 'read' as const, prints: [{ hash: CLEAN_PRINT, quality: 1 }] }),
  printsCheck: async () => 'clean' as const,
};

describe('with the picture check on, a picture needs prints and a clean check', () => {
  it('refuses a picture when no check is handed in', async () => {
    rig = await startRig({ env: ON, ...{ reader: CHECKED.reader } });
    const { status } = await put(rig, 'a.png', bytes.png(), 'image/png');
    expect(status).toBe(415);
    expect(storedPuts(rig)).toBe(0);
  });

  it('refuses a picture whose check says refused', async () => {
    rig = await startRig({ env: ON, ...CHECKED, printsCheck: async () => 'refused' });
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(415);
    expect(storedPuts(rig)).toBe(0);
  });

  it('refuses a picture the reader could not answer', async () => {
    rig = await startRig({
      env: ON,
      reader: async () => ({ kind: 'no-answer' as const }),
      printsCheck: CHECKED.printsCheck,
    });
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(415);
    expect(storedPuts(rig)).toBe(0);
  });
});

describe('with the picture check on', () => {
  it.each([
    ['jpeg', bytes.jpeg(), 'a.jpg', 'image/jpeg'],
    ['png', bytes.png(), 'a.png', 'image/png'],
    ['webp', bytes.webp(), 'a.webp', 'image/webp'],
    ['gif', bytes.gif(1), 'a.gif', 'image/gif'],
    ['animated gif', bytes.gif(3), 'a.gif', 'image/gif'],
    ['animated webp', bytes.animatedWebp(), 'a.webp', 'image/webp'],
  ])('stores a %s', async (_name, body, key, type) => {
    rig = await startRig({ env: ON, ...CHECKED });
    const { status } = await put(rig, key, body, type);
    expect(status).toBe(200);
    expect(storedPuts(rig)).toBe(1);
  });

  // SVG and icons are refused by the kind gate that the earlier commits add to
  // the body stage: its own code, file-kind-refused, status 403. Not this gate.
  it.each([
    ['svg named .svg', bytes.svg(), 'a.svg', 'image/svg+xml'],
    ['svg named .png', bytes.svg(), 'a.png', 'image/png'],
    ['compressed svg', bytes.svgz(), 'a.svgz', 'image/svg+xml'],
    ['icon named .ico', bytes.ico(), 'a.ico', 'image/x-icon'],
  ])('refuses %s with the kind gate and stores nothing', async (_name, body, key, type) => {
    rig = await startRig({ env: ON, ...CHECKED });
    const { status } = await put(rig, key, body, type);
    expect(status).toBe(403);
    expect(storedPuts(rig)).toBe(0);
  });

  it.each([
    ['truncated jpeg', bytes.jpeg().subarray(0, bytes.jpeg().length - 2), 'a.jpg', 'image/jpeg'],
    ['html named .jpg', bytes.html(), 'page.jpg', 'image/jpeg'],
  ])('refuses %s with the picture check and stores nothing', async (_name, body, key, type) => {
    rig = await startRig({ env: ON, ...CHECKED });
    const { status, result } = await put(rig, key, body, type);
    expect(status).toBe(415);
    expect(result.text).toContain('<Code>InvalidRequest</Code>');
    expect(result.text).toContain(FIXED);
    expect(storedPuts(rig)).toBe(0);
  });

  it('answers the one fixed message for every picture it refuses', async () => {
    rig = await startRig({ env: ON, ...CHECKED });
    const truncated = await put(rig, 'a.jpg', bytes.jpeg().subarray(0, 40), 'image/jpeg');
    const html = await put(rig, 'page.jpg', bytes.html(), 'image/jpeg');
    expect(truncated.result.text).toBe(html.result.text);
    expect(html.result.text.toLowerCase()).not.toMatch(/html|jpeg|truncat/);
  });

  it('lets a video or a PDF pass unchanged, as today', async () => {
    rig = await startRig({ env: ON, ...CHECKED });
    expect((await put(rig, 'clip.mp4', bytes.mp4(), 'video/mp4')).status).toBe(200);
    expect((await put(rig, 'doc.pdf', bytes.pdf(), 'application/pdf')).status).toBe(200);
    expect(storedPuts(rig)).toBe(2);
  });
});

describe('with the picture check off, an svg or icon is refused on every plan', () => {
  // The body stage judges the bytes whatever the switch says: the server must hand
  // every upload's kind claims to the body read, not only with the switch on.
  const HIDDEN_SVG = Buffer.from(`<!--${'x'.repeat(KIND_SNIFF_BYTES * 2)}--><svg/>`);

  it.each([
    ['svg named .png', bytes.svg(), 'a.png', 'image/png'],
    ['icon named .png', bytes.ico(), 'a.png', 'image/png'],
    ['svg named .jpg, hidden behind a huge comment', HIDDEN_SVG, 'a.jpg', 'image/jpeg'],
  ])('refuses %s and stores nothing', async (_name, body, key, type) => {
    rig = await startRig();
    const { status } = await put(rig, key, body, type);
    expect(status).toBe(403);
    expect(storedPuts(rig)).toBe(0);
  });

  it('refuses an svg sent brotli-compressed, which the bytes check cannot read', async () => {
    rig = await startRig();
    const { status } = await put(rig, 'a.jpg', brotliCompressSync(bytes.svg()), 'image/jpeg', {
      'content-encoding': 'br',
    });
    expect(status).toBe(403);
    expect(storedPuts(rig)).toBe(0);
  });

  it('still stores a png, which the switch off admits as today', async () => {
    rig = await startRig();
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(200);
    expect(storedPuts(rig)).toBe(1);
  });
});

describe("with the picture check off, the request path is today's", () => {
  it('stores a truncated jpeg that the switch on would refuse', async () => {
    rig = await startRig();
    const truncated = bytes.jpeg().subarray(0, bytes.jpeg().length - 2);
    expect((await put(rig, 'a.jpg', truncated, 'image/jpeg')).status).toBe(200);
    expect(storedPuts(rig)).toBe(1);
  });

  it('is the default: the setting is read as off when it is absent', () => {
    expect(loadConfig(base()).pictureCheck).toBe(false);
  });
});

describe('the picture check setting', () => {
  it('reads true as on and refuses any other value', () => {
    const withSocket = {
      ...base(),
      STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: '/run/answer.sock',
      STORAGE_GATEWAY_PICTURE_READER_SOCKET: '/run/picture-reader/reader.sock',
    };
    expect(loadConfig({ ...withSocket, STORAGE_GATEWAY_PICTURE_CHECK: 'true' }).pictureCheck).toBe(
      true
    );
    expect(() => loadConfig({ ...withSocket, STORAGE_GATEWAY_PICTURE_CHECK: 'yes' })).toThrow(
      ConfigError
    );
  });

  it('refuses to start with the check on and no safety socket path', () => {
    expect(() => loadConfig({ ...base(), STORAGE_GATEWAY_PICTURE_CHECK: 'true' })).toThrow(
      /LOCAL_ANSWER_SOCKET/
    );
  });

  it('is media only: a state process refuses it', () => {
    expect(() =>
      loadConfig({
        ...base(),
        STORAGE_GATEWAY_PROFILE: 'state',
        STORAGE_GATEWAY_STATE_BUCKET: 'state-bucket-a',
        STORAGE_GATEWAY_PICTURE_CHECK: 'true',
      })
    ).toThrow(ConfigError);
  });
});

function base(): Record<string, string> {
  return {
    STORAGE_GATEWAY_REGION: 'nbg1',
    STORAGE_GATEWAY_UPSTREAM_ENDPOINT: 'https://storage.example.invalid',
    STORAGE_GATEWAY_UPSTREAM_KEY_ID_FILE: '/run/k',
    STORAGE_GATEWAY_UPSTREAM_SECRET_FILE: '/run/s',
    STORAGE_GATEWAY_STORE_PATH: '/var/lib/gw/store.sqlite',
    STORAGE_GATEWAY_STORE_ANCHOR_PATH: '/var/lib/gw/generation',
    STORAGE_GATEWAY_SPOOL_DIR: '/var/lib/gw/spool',
  };
}
