// Uploads a demo's referenced media through a real Ghost's admin upload routes,
// using the upload step in src/promotionUpload.ts. Against a clean tenant every
// referenced file must answer at its recorded address, and a second run must
// upload nothing. Against a tenant whose scanner holds one image on its hash
// list, that image must be refused at its own upload and stop the run.
//
// Usage (Node 22.18 or later runs TypeScript directly):
//   IMAGE=ghost-platform:ci node --test test/image/promotionUpload.image.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { GhostAdmin } from '../../../../test/test-support/ghost-admin.mjs';
import { GhostContainer } from '../../../../test/test-support/ghost-container.mjs';
import {
  ScannerRefusedError,
  uploadPromotionMedia,
  type MediaFile,
  type UploadRequest,
  type Uploader,
} from '../../src/promotionUpload.ts';
import { mediaFile } from '../helpers/media.ts';

const PASSWORD = 'Xk9-promotion-upload-image-test-1234';
const REPORT = 'files/report.pdf';
const HERO = 'images/2026/11/hero.png';
const PHOTO = 'images/2026/11/my photo (1).png';
const containers: GhostContainer[] = [];

/** A valid 1x1 greyscale PNG; the shade makes each file's bytes, and so its hash, differ. */
function makePng(shade: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  const idat = zlib.deflateSync(Buffer.from([0, shade]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const MEDIA_BYTES: { rel: string; data: Buffer }[] = [
  { rel: HERO, data: makePng(10) },
  { rel: PHOTO, data: makePng(200) },
  {
    rel: REPORT,
    data: Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'ascii'),
  },
  { rel: 'images/2026/11/unused.png', data: makePng(99) },
];
const MEDIA: MediaFile[] = MEDIA_BYTES.map((m) => mediaFile(m.rel, m.data));

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

function multipart(filename: string, contentType: string, data: Uint8Array) {
  const boundary = `----promotionupload${crypto.randomBytes(8).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, Buffer.from(data), tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function contentTypeOf(filename: string): string {
  return filename.endsWith('.pdf') ? 'application/pdf' : 'image/png';
}

async function freshGhost(email: string, extraEnv: Record<string, string> = {}) {
  const container = await GhostContainer.start(extraEnv);
  containers.push(container);
  const admin = new GhostAdmin(container);
  await admin.setupOwner({ email, password: PASSWORD, siteTitle: 'PROMOTION_UPLOAD_TEST' });
  return { container, admin };
}

/** The real uploader: Ghost's own admin upload route for each route. 415 is the scanner's refusal. */
function ghostUploader(admin: GhostAdmin, calls: UploadRequest[]): Uploader {
  return async (request) => {
    calls.push(request);
    const form = multipart(
      request.filename,
      contentTypeOf(request.filename),
      MEDIA_BYTES.find((m) => m.rel === request.rel)!.data
    );
    const res = await admin.call('POST', `/${request.route}/upload/`, form.body, {
      'content-type': form.contentType,
    });
    if (res.status === 200 || res.status === 201) {
      const json = JSON.parse(res.text) as Record<string, { url: string }[]>;
      return { ok: true, url: json[request.route]![0]!.url };
    }
    return {
      ok: false,
      status: res.status,
      detail: res.text.slice(0, 200),
      refusedByScanner: res.status === 415,
    };
  };
}

describe('a demo media, uploaded through a tenant Ghost', { timeout: 900_000 }, () => {
  after(() => {
    for (const container of containers) container.remove();
  });

  it('every referenced file answers at its address; a second run uploads nothing', async () => {
    // The files store takes the referenced PDF, which only the professional
    // tier stores (image-kind.md); the images still go through the check.
    const { container, admin } = await freshGhost('owner-clean@example.test', {
      storage__images__verdictSource: 'in-process-fake',
      storage__files__verdictSource: 'in-process-fake',
      storage__files__tier: 'professional',
    });
    const answersAt = async (url: string): Promise<boolean> =>
      (await container.request('GET', new URL(url).pathname)).status === 200;
    const referenced = [HERO, PHOTO, REPORT];

    const firstCalls: UploadRequest[] = [];
    const first = await uploadPromotionMedia({
      referenced,
      files: MEDIA,
      recorded: new Map(),
      uploader: ghostUploader(admin, firstCalls),
      answersAt,
    });
    assert.deepEqual(first.failed, []);
    assert.equal(first.uploaded, 3);
    assert.equal(first.unreferenced, 1, 'the unused image is counted, not uploaded');
    assert.deepEqual(
      firstCalls.map((c) => c.route),
      ['files', 'images', 'images'],
      'the referenced files are sorted by path: files/ first, then the two images'
    );
    for (const rel of referenced) {
      const url = first.uploads.get(rel);
      assert.ok(url, `${rel} has a recorded address`);
      assert.equal(await answersAt(url), true, `${rel} answers at its recorded address`);
    }

    const secondCalls: UploadRequest[] = [];
    const second = await uploadPromotionMedia({
      referenced,
      files: MEDIA,
      recorded: first.uploads,
      uploader: ghostUploader(admin, secondCalls),
      answersAt,
    });
    assert.deepEqual(secondCalls, [], 'a second run uploads nothing');
    assert.equal(second.uploaded, 0);
    assert.equal(second.skipped, 3);
    assert.deepEqual(second.uploads, first.uploads);
  });

  it('CONTROL: an image on the hash list is refused at its own upload and stops the run', async () => {
    const digest = sha256(makePng(200));
    const refuse = JSON.stringify({
      [digest]: { classification: 'harmful-abusive-material', matchType: 'exact' },
    });
    const { container, admin } = await freshGhost('owner-control@example.test', {
      storage__images__verdictSource: 'in-process-fake',
      storage__images__refuse: refuse,
      storage__files__verdictSource: 'in-process-fake',
      // The run uploads the PDF before it reaches the refused image.
      storage__files__tier: 'professional',
    });
    const answersAt = async (url: string): Promise<boolean> =>
      (await container.request('GET', new URL(url).pathname)).status === 200;

    const calls: UploadRequest[] = [];
    const run = uploadPromotionMedia({
      referenced: [HERO, PHOTO, REPORT],
      files: MEDIA,
      recorded: new Map(),
      uploader: ghostUploader(admin, calls),
      answersAt,
    });
    const error: unknown = await run.then(
      () => null,
      (e: unknown) => e
    );
    assert.ok(error instanceof ScannerRefusedError, 'the run must stop with a scanner refusal');
    assert.equal(error.rel, PHOTO, 'the refusal names the hash-listed file');
    assert.equal(error.status, 415);
    assert.deepEqual(
      calls.map((c) => c.rel),
      [REPORT, HERO, PHOTO],
      'the refused file is the last one attempted'
    );
    assert.ok(error.uploads.has(REPORT), 'the answers before the refusal are kept for the record');
    assert.equal(error.uploads.has(PHOTO), false);
  });
});
