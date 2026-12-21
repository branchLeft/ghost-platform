import { describe, expect, it } from 'vitest';
import {
  ScannerRefusedError,
  uploadPromotionMedia,
  type MediaFile,
  type UploadAnswer,
  type UploadRequest,
} from '../../src/promotionUpload.js';
import { mediaFile } from '../helpers/media.js';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const FILES: MediaFile[] = [
  mediaFile('images/2026/11/hero.jpg', bytes('hero')),
  mediaFile('images/2026/11/my photo (1).JPG', bytes('photo')),
  mediaFile('files/report.pdf', bytes('pdf')),
  mediaFile('images/2026/11/unused.png', bytes('unused')),
];

function fakeUploader(
  refuse: string[] = [],
  fail: string[] = []
): { uploader: (r: UploadRequest) => Promise<UploadAnswer>; calls: UploadRequest[] } {
  const calls: UploadRequest[] = [];
  return {
    calls,
    uploader: async (request) => {
      calls.push(request);
      if (refuse.includes(request.rel)) {
        return { ok: false, status: 415, detail: 'hash list', refusedByScanner: true };
      }
      if (fail.includes(request.rel)) {
        return { ok: false, status: 500, detail: 'boom', refusedByScanner: false };
      }
      return { ok: true, url: `https://media.example.test/t/${request.filename}` };
    },
  };
}

const alwaysAnswers = async (): Promise<boolean> => true;

describe('uploadPromotionMedia', () => {
  it('uploads referenced files in order, images to the images route and others to files', async () => {
    const { uploader, calls } = fakeUploader();
    const result = await uploadPromotionMedia({
      referenced: [
        'images/2026/11/hero.jpg',
        'images/2026/11/my photo (1).JPG',
        'files/report.pdf',
      ],
      files: FILES,
      recorded: new Map(),
      uploader,
      answersAt: alwaysAnswers,
    });
    expect(calls.map((c) => [c.rel, c.route])).toEqual([
      ['files/report.pdf', 'files'],
      ['images/2026/11/hero.jpg', 'images'],
      ['images/2026/11/my photo (1).JPG', 'images'],
    ]);
    expect(result.uploads.get('images/2026/11/my photo (1).JPG')).toBe(
      'https://media.example.test/t/my photo (1).JPG'
    );
    expect(result.uploaded).toBe(3);
    expect(result.skipped).toBe(0);
    expect(result.failed).toEqual([]);
  });

  it('counts unreferenced files and never uploads them', async () => {
    const { uploader, calls } = fakeUploader();
    const result = await uploadPromotionMedia({
      referenced: ['images/2026/11/hero.jpg'],
      files: FILES,
      recorded: new Map(),
      uploader,
      answersAt: alwaysAnswers,
    });
    expect(result.unreferenced).toBe(3);
    expect(calls.map((c) => c.rel)).toEqual(['images/2026/11/hero.jpg']);
    expect(result.uploads.has('images/2026/11/unused.png')).toBe(false);
  });

  it('reports a non-scanner failure and carries on', async () => {
    const { uploader } = fakeUploader([], ['images/2026/11/hero.jpg']);
    const result = await uploadPromotionMedia({
      referenced: ['images/2026/11/hero.jpg', 'files/report.pdf'],
      files: FILES,
      recorded: new Map(),
      uploader,
      answersAt: alwaysAnswers,
    });
    expect(result.failed).toEqual([
      { rel: 'images/2026/11/hero.jpg', reason: 'upload answered 500: boom' },
    ]);
    expect(result.uploads.has('files/report.pdf')).toBe(true);
  });

  it('reports a referenced file that is not in the carried media', async () => {
    const { uploader } = fakeUploader();
    const result = await uploadPromotionMedia({
      referenced: ['images/missing.png'],
      files: FILES,
      recorded: new Map(),
      uploader,
      answersAt: alwaysAnswers,
    });
    expect(result.failed).toEqual([
      {
        rel: 'images/missing.png',
        reason: 'referenced by the export but not in the carried media',
      },
    ]);
  });

  it('a second run with the recorded answers uploads nothing', async () => {
    const first = fakeUploader();
    const firstRun = await uploadPromotionMedia({
      referenced: ['images/2026/11/hero.jpg', 'files/report.pdf'],
      files: FILES,
      recorded: new Map(),
      uploader: first.uploader,
      answersAt: alwaysAnswers,
    });
    const second = fakeUploader();
    const secondRun = await uploadPromotionMedia({
      referenced: ['images/2026/11/hero.jpg', 'files/report.pdf'],
      files: FILES,
      recorded: firstRun.uploads,
      uploader: second.uploader,
      answersAt: alwaysAnswers,
    });
    expect(second.calls).toEqual([]);
    expect(secondRun.uploaded).toBe(0);
    expect(secondRun.skipped).toBe(2);
    expect(secondRun.uploads).toEqual(firstRun.uploads);
  });

  it('re-uploads a recorded file whose address no longer answers', async () => {
    const { uploader, calls } = fakeUploader();
    const result = await uploadPromotionMedia({
      referenced: ['images/2026/11/hero.jpg'],
      files: FILES,
      recorded: new Map([['images/2026/11/hero.jpg', 'https://media.example.test/gone']]),
      uploader,
      answersAt: async () => false,
    });
    expect(calls).toHaveLength(1);
    expect(result.uploads.get('images/2026/11/hero.jpg')).toBe(
      'https://media.example.test/t/hero.jpg'
    );
  });

  it('a scanner refusal stops the run with the file name and the answer', async () => {
    const { uploader, calls } = fakeUploader(['images/2026/11/hero.jpg']);
    const run = uploadPromotionMedia({
      referenced: [
        'files/report.pdf',
        'images/2026/11/hero.jpg',
        'images/2026/11/my photo (1).JPG',
      ],
      files: FILES,
      recorded: new Map(),
      uploader,
      answersAt: alwaysAnswers,
    });
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScannerRefusedError);
    const refused = error as ScannerRefusedError;
    expect(refused.rel).toBe('images/2026/11/hero.jpg');
    expect(refused.status).toBe(415);
    expect(refused.detail).toBe('hash list');
    expect(refused.uploads.get('files/report.pdf')).toBe('https://media.example.test/t/report.pdf');
    expect(calls.map((c) => c.rel)).not.toContain('images/2026/11/my photo (1).JPG');
  });
});
