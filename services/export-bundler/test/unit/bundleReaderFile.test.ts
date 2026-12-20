import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTar } from '../../src/archive.js';
import { BundleReadError, readTar, readTarFile } from '../../src/bundleReader.js';
import { ghostSiteHttp } from '../../src/siteImportHttp.js';
import { readAll } from '../helpers/media.js';

const VIDEO = Buffer.alloc(3 * 1024 * 1024 + 17, 0x56);

function tarFile(): { path: string; tar: Buffer } {
  const tar = buildTar(
    [
      { name: 'content_and_settings.json', data: '{"db":[]}' },
      { name: 'content/media/2026/11/clip.mp4', data: VIDEO },
      { name: 'content/images/2026/11/empty.png', data: '' },
      { name: 'members.csv', data: 'email\n' },
    ],
    0
  );
  const path = join(mkdtempSync(join(tmpdir(), 'bundle-file-')), 'bundle.tar');
  writeFileSync(path, tar);
  return { path, tar };
}

describe('readTarFile', () => {
  it('reads the small entries and leaves media on disk, hashed and streamable', async () => {
    const { path, tar } = tarFile();
    const read = await readTarFile(path);
    expect(read.files.map((f) => f.name)).toEqual(
      readTar(tar)
        .map((f) => f.name)
        .filter((n) => !n.startsWith('content/'))
    );
    const clip = read.media.find((m) => m.name === 'content/media/2026/11/clip.mp4')!;
    expect(clip.size).toBe(VIDEO.length);
    expect(clip.sha256).toBe(createHash('sha256').update(VIDEO).digest('hex'));
    expect((await readAll(clip.open())).equals(VIDEO)).toBe(true);
    const empty = read.media.find((m) => m.name === 'content/images/2026/11/empty.png')!;
    expect((await readAll(empty.open())).length).toBe(0);
  });

  it('refuses a tar cut short, as the in-memory reader does', async () => {
    const { tar } = tarFile();
    const path = join(mkdtempSync(join(tmpdir(), 'bundle-file-')), 'cut.tar');
    writeFileSync(path, tar.subarray(0, 4096));
    await expect(readTarFile(path)).rejects.toThrow(BundleReadError);
  });
});

describe('the upload is streamed', () => {
  it('sends the file as the request is read, with the length stated up front', async () => {
    let length = 0;
    let received = Buffer.alloc(0);
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received = Buffer.concat(chunks);
        length = Number(req.headers['content-length']);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ files: [{ url: 'https://tenant.example.test/content/files/x.pdf' }] })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const { path } = tarFile();
      const clip = (await readTarFile(path)).media.find((m) => m.name.endsWith('clip.mp4'))!;
      const http = ghostSiteHttp({
        siteUrl: 'https://tenant.example.test',
        sign: () => 'Ghost token',
        port,
      });
      const answer = await http.uploader({
        route: 'files',
        rel: 'files/x.pdf',
        filename: 'x.pdf',
        size: clip.size,
        open: clip.open,
      });
      expect(answer).toEqual({ ok: true, url: 'https://tenant.example.test/content/files/x.pdf' });
      expect(received.length).toBe(length);
      expect(received.includes(VIDEO)).toBe(true);
    } finally {
      server.close();
    }
  });
});
