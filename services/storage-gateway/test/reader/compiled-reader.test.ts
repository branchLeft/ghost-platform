import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireInCi } from '../support/ci-guard.js';
import {
  createFingerprintPool,
  defaultChildEntry,
  lockedExecArgv,
  type FingerprintPool,
} from '../../src/reader/fingerprint-pool.js';
import { createReaderServer, selfTestSource } from '../../src/reader/server.js';
import { samplePicture } from '../../src/reader/self-test.js';

// The reader as the image runs it: the package compiled the way the Dockerfile's
// build does (tsc, then the shared PDQ copy), and the compiled child run under the
// production lock. The picture library is needed for the real decode; where it does
// not resolve, the decode tests are skipped and the names test still runs.

const here = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(here, '../..');
const ADAPTER_FIXTURES = resolve(PKG, '../../adapters/scanning-storage/test/fixtures');
const HASH_OF_CLEAN_PNG = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';

function sharpResolves(): boolean {
  try {
    createRequire(join(PKG, 'src', 'reader', 'x.ts'))('sharp');
    return true;
  } catch {
    return false;
  }
}

// The lock reads only under the package's own folders. In a checkout whose node_modules is a link, the real
// path of a file is elsewhere, so the link's target is allowed as well.
const LOCK = [
  ...lockedExecArgv(PKG),
  `--allow-fs-read=${realpathSync(PKG)}/*`,
  ...(existsSync(join(PKG, 'node_modules'))
    ? [`--allow-fs-read=${realpathSync(join(PKG, 'node_modules'))}/*`]
    : []),
];
// Compiled into a real folder of the package (not under node_modules, which may be a link whose real path the lock does not allow).
const OUT = mkdtempSync(join(PKG, '.reader-build-'));
let child = '';

beforeAll(() => {
  const tsc = join(PKG, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', join(PKG, 'tsconfig.build.json'), '--outDir', OUT], {
    cwd: PKG,
    stdio: 'pipe',
  });
  cpSync(join(PKG, 'src', 'pictures', 'shared'), join(OUT, 'pictures', 'shared'), {
    recursive: true,
  });
  child = join(OUT, 'reader', 'fingerprint-child.js');
}, 120_000);

afterAll(() => {
  rmSync(OUT, { recursive: true, force: true });
});

describe('the names the build writes are the names the reader starts', () => {
  it('writes the reader entry point and the child under the names the code uses', () => {
    expect(existsSync(join(OUT, 'reader', 'main.js'))).toBe(true);
    expect(existsSync(join(OUT, 'reader', basename(defaultChildEntry())))).toBe(true);
    expect(dirname(defaultChildEntry())).toBe(join(PKG, 'src', 'reader'));
    expect(existsSync(join(OUT, 'pictures', 'shared', 'pdq.cjs'))).toBe(true);
  });

  it('is copied whole into the image by the Dockerfile’s build path', () => {
    const dockerfile = readFileSync(join(PKG, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('COPY --from=build /app/dist ./dist');
    expect(dockerfile).toContain('RUN pnpm run build');
  });
});

requireInCi(sharpResolves(), 'the image decoder (sharp)');

describe.runIf(!sharpResolves())(
  'without the picture library, the child answers that it has no decoder',
  () => {
    it('gives the file no answer, and never a refusal of the file', async () => {
      const pool = createFingerprintPool({
        childEntry: child,
        childExecArgv: LOCK,
        timeoutMs: 20_000,
      });
      try {
        expect(await pool.fingerprint(samplePicture())).toEqual({ ok: false, reason: 'no-child' });
      } finally {
        pool.close();
      }
    });
  }
);

describe.runIf(sharpResolves())('the real child, under the production lock', () => {
  let pool: FingerprintPool;
  beforeAll(() => {
    pool = createFingerprintPool({
      childEntry: child,
      childExecArgv: LOCK,
      size: 2,
      queueLimit: 4,
      timeoutMs: 20_000,
    });
  });
  afterAll(() => pool.close());

  // Pictures the library makes here, so no binary fixture is kept in the repository.
  let sharp: (
    input: Buffer,
    options?: object
  ) => { jpeg(): { toBuffer(): Promise<Buffer> }; png(): { toBuffer(): Promise<Buffer> } };
  const gradient = samplePicture();
  const inverse = Buffer.alloc(64 * 64 * 3);
  for (let i = 0; i < inverse.length; i += 1) inverse[i] = 255 - ((i * 7) % 256);
  let jpegA: Buffer = Buffer.alloc(0);
  let jpegB: Buffer = Buffer.alloc(0);
  let pngB: Buffer = Buffer.alloc(0);
  let hashA = '';
  let hashB = '';
  let hashGradient = '';
  let hashPngB = '';

  beforeAll(async () => {
    sharp = createRequire(join(PKG, 'src', 'reader', 'x.ts'))('sharp');
    jpegA = await sharp(gradient).jpeg().toBuffer();
    jpegB = await sharp(inverse, { raw: { width: 64, height: 64, channels: 3 } })
      .jpeg()
      .toBuffer();
    pngB = await sharp(inverse, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const [a, b, c, g] = await Promise.all([
      pool.fingerprint(jpegA),
      pool.fingerprint(jpegB),
      pool.fingerprint(pngB),
      pool.fingerprint(gradient),
    ]);
    if (!a.ok || !b.ok || !c.ok || !g.ok)
      throw new Error('the library could not make the test pictures');
    hashA = a.prints[0]?.hash ?? '';
    hashB = b.prints[0]?.hash ?? '';
    hashPngB = c.prints[0]?.hash ?? '';
    hashGradient = g.prints[0]?.hash ?? '';
  }, 60_000);

  it.each([
    ['clean.png', HASH_OF_CLEAN_PNG],
    ['bad.png', 'ETQAABE0E6AAABE0LEsRNBE0ETSCAFVLAAAZDBE0AX4='],
  ])('%s gets the hash the adapter’s test holds', async (file, hash) => {
    const outcome = await pool.fingerprint(readFileSync(join(ADAPTER_FIXTURES, file)));
    expect(outcome).toMatchObject({ ok: true, prints: [{ hash }] });
  });

  it('a JPEG followed by a JPEG gets both fingerprints', async () => {
    const outcome = await pool.fingerprint(Buffer.concat([jpegA, jpegB]));
    expect(outcome).toMatchObject({ ok: true, prints: [{ hash: hashA }, { hash: hashB }] });
  });

  it('a PNG followed by a JPEG gets both fingerprints', async () => {
    const outcome = await pool.fingerprint(Buffer.concat([gradient, jpegB]));
    expect(outcome).toMatchObject({ ok: true, prints: [{ hash: hashGradient }, { hash: hashB }] });
  });

  it('a phone photo with its second picture listed in its MPF index gets both', async () => {
    const photo = withMpf(jpegA);
    const outcome = await pool.fingerprint(Buffer.concat([photo, jpegB]));
    expect(outcome).toMatchObject({ ok: true, prints: [{ hash: hashA }, { hash: hashB }] });
  });

  it('a JPEG followed by a damaged JPEG header cut short by the end of the file is refused', async () => {
    // A JPEG header (SOI, then an APP0 segment) cut short: a picture that does not open, so the file is refused.
    const cut = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const outcome = await pool.fingerprint(Buffer.concat([jpegA, cut]));
    expect(outcome).toEqual({ ok: false, reason: 'refused-by-child', detail: 'unreadable' });
  });

  it('a JPEG followed by FF D8 FF with no JPEG marker after it is read as one picture (a known limit, not a refusal)', async () => {
    // Compressed data can hold FF D8 FF by chance; with no parseable marker chain it is not a header.
    // This is the stray-byte case the README records: the second picture is passed over, not refused.
    const outcome = await pool.fingerprint(
      Buffer.concat([jpegA, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11])])
    );
    expect(outcome).toMatchObject({ ok: true, prints: [{ hash: hashA }] });
  });

  it('a JPEG followed by bytes that are not a picture is read as one picture', async () => {
    const outcome = await pool.fingerprint(
      Buffer.concat([jpegA, Buffer.from('a trailer, not a picture')])
    );
    expect(outcome).toMatchObject({ ok: true, prints: [{ hash: hashA }] });
  });

  it('reads files one after another, each in its own child', async () => {
    const a = await pool.fingerprint(jpegA);
    const b = await pool.fingerprint(pngB);
    const c = await pool.fingerprint(jpegA);
    expect(a).toMatchObject({ ok: true, prints: [{ hash: hashA }] });
    expect(b).toMatchObject({ ok: true, prints: [{ hash: hashPngB }] });
    expect(c).toMatchObject({ ok: true, prints: [{ hash: hashA }] });
  });
});

/** A JPEG with an MPF index (an APP2 segment after the start-of-image marker) that lists a picture placed right behind it. */
function withMpf(photo: Buffer): Buffer {
  const tiff = Buffer.alloc(8 + 2 + 3 * 12 + 4 + 32);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(0x002a, 2);
  tiff.writeUInt32BE(8, 4);
  const ifd = 8;
  tiff.writeUInt16BE(3, ifd);
  const entry = (at: number, tag: number, type: number, count: number, value: number): void => {
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  };
  const data = ifd + 2 + 3 * 12 + 4;
  entry(ifd + 2, 0xb000, 7, 4, 0x30313030);
  entry(ifd + 2 + 12, 0xb001, 4, 1, 2);
  entry(ifd + 2 + 24, 0xb002, 7, 32, data);
  tiff.writeUInt32BE(0, ifd + 2 + 36);
  // The secondary begins right behind the photo: its offset from the TIFF header is the photo's length less the header's place.
  const app2Bytes = 2 + 2 + 4 + tiff.length;
  const secondAt = photo.length + app2Bytes;
  tiff.writeUInt32BE(secondAt - 10, data + 16 + 8);
  const body = Buffer.concat([Buffer.from('MPF\0', 'latin1'), tiff]);
  const app2 = Buffer.concat([Buffer.from([0xff, 0xe2, 0, body.length + 2]), body]);
  return Buffer.concat([photo.subarray(0, 2), app2, photo.subarray(2)]);
}

describe.runIf(sharpResolves())('the reader over a real unix socket, with the real child', () => {
  let dir = '';
  let pool: FingerprintPool | undefined;
  let server: ReturnType<typeof createReaderServer> | undefined;
  let socketPath = '';

  beforeAll(async () => {
    // A socket path is short on macOS: the system temporary folder, not the package.
    dir = mkdtempSync(join(tmpdir(), 'reader-socket-'));
    socketPath = join(dir, 'reader.sock');
    pool = createFingerprintPool({ childEntry: child, childExecArgv: LOCK, timeoutMs: 20_000 });
    server = createReaderServer({
      pool,
      maxBytes: 64 * 1024 * 1024,
      selfTest: selfTestSource(pool, samplePicture()),
    });
    await new Promise<void>((done) => server?.listen(socketPath, () => done()));
  }, 60_000);

  afterAll(async () => {
    pool?.close();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    rmSync(dir, { recursive: true, force: true });
  });

  function post(bytes: Buffer): Promise<{ status: number; body: string }> {
    return new Promise((resolveReply, reject) => {
      const req = request(
        {
          socketPath,
          method: 'POST',
          path: '/v1/fingerprints',
          headers: { 'content-length': String(bytes.length) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolveReply({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      req.on('error', reject);
      req.end(bytes);
    });
  }

  it('answers a clean PNG and a JPEG behind a JPEG, each with every fingerprint', async () => {
    const png = await post(readFileSync(join(ADAPTER_FIXTURES, 'clean.png')));
    expect(JSON.parse(png.body)).toEqual({
      result: 'read',
      fingerprints: [{ hash: HASH_OF_CLEAN_PNG, quality: expect.any(Number) }],
    });
    const two = await post(
      Buffer.concat([
        readFileSync(join(ADAPTER_FIXTURES, 'clean.png')),
        readFileSync(join(ADAPTER_FIXTURES, 'clean.png')),
      ])
    );
    expect(JSON.parse(two.body).fingerprints).toHaveLength(2);
  });

  it('answers a file that is not a picture as unreadable', async () => {
    const reply = await post(Buffer.from('not a picture at all'));
    expect(JSON.parse(reply.body)).toEqual({ result: 'refused', kind: 'unreadable' });
  });

  it('reports healthy once the start-up picture is read', async () => {
    let status = 0;
    for (let i = 0; i < 30 && status !== 200; i += 1) {
      status = await new Promise<number>((done, reject) => {
        const req = request({ socketPath, method: 'GET', path: '/healthz' }, (res) => {
          res.resume();
          res.on('end', () => done(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end();
      });
      if (status !== 200) await new Promise((r) => setTimeout(r, 200));
    }
    expect(status).toBe(200);
  });
});

// A picture with real transparency is asked about as a reader draws it: the child must answer every hash the
// adapter reads from it (the stored pixels, then its white and black drawings), not the first alone.
describe.runIf(sharpResolves())('a transparent picture, through the real child', () => {
  let pool: FingerprintPool | undefined;
  let transparent: Buffer = Buffer.alloc(0);
  let expected: string[] = [];

  beforeAll(async () => {
    const sharp = createRequire(join(PKG, 'src', 'reader', 'x.ts'))('sharp') as (
      input: Buffer,
      options?: object
    ) => { png(): { toBuffer(): Promise<Buffer> } };
    // Left half opaque, right half fully transparent: real transparency, so the adapter adds two drawings.
    const raw = Buffer.alloc(64 * 64 * 4);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const i = (y * 64 + x) * 4;
        raw[i] = (x * 4) & 255;
        raw[i + 1] = (y * 4) & 255;
        raw[i + 2] = 128;
        raw[i + 3] = x < 32 ? 255 : 0;
      }
    }
    transparent = await sharp(raw, { raw: { width: 64, height: 64, channels: 4 } })
      .png()
      .toBuffer();
    const pdq = createRequire(join(PKG, 'src', 'pictures', 'shared', 'index.ts'))('./pdq.cjs') as {
      pdqHashOfImage(buffer: Buffer): Promise<{ hashes: string[] }>;
    };
    expected = (await pdq.pdqHashOfImage(transparent)).hashes;
    pool = createFingerprintPool({ childEntry: child, childExecArgv: LOCK, timeoutMs: 20_000 });
  }, 60_000);

  afterAll(() => pool?.close());

  it('gives a print for each hash the adapter reads, in its order', async () => {
    expect(expected.length).toBeGreaterThan(1);
    const answer = await pool?.fingerprint(transparent);
    if (answer === undefined || !answer.ok) throw new Error('the child could not read the picture');
    expect(answer.prints.map((p) => p.hash)).toEqual(expected);
  });
});
