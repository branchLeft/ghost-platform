import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  KIND_SNIFF_BYTES,
  contentTypeOf,
  kindRefusal,
} from '../src/kind-refusal.js';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
const PNG_HEAD = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d,
]);
const JPEG_HEAD = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0,
]);
const NONE = {};

describe('kindRefusal by bytes alone', () => {
  it('refuses a plain svg document', async () => {
    expect(await kindRefusal(Buffer.from(SVG), true, NONE)).toBe('svg');
  });

  it('refuses an svg behind a BOM, whitespace, an XML declaration, comments and a doctype', async () => {
    const text =
      '\uFEFF \n<?xml version="1.0"?>\n<!-- hi --><!DOCTYPE svg [ <!ENTITY a "b"> ]>\n<svg:svg/>';
    expect(await kindRefusal(Buffer.from(text, 'utf8'), true, NONE)).toBe(
      'svg',
    );
  });

  it('refuses a UTF-16 little-endian svg', async () => {
    expect(
      await kindRefusal(Buffer.from('\uFEFF' + SVG, 'utf16le'), true, NONE),
    ).toBe('svg');
  });

  it('refuses a gzip-compressed svg (svgz) by its inner bytes', async () => {
    expect(await kindRefusal(gzipSync(SVG), true, NONE)).toBe('svgz');
  });

  it('refuses ICO, CUR and ICNS headers', async () => {
    expect(
      await kindRefusal(Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]), true, NONE),
    ).toBe('icon');
    expect(
      await kindRefusal(Buffer.from([0, 0, 2, 0, 1, 0, 16, 16]), true, NONE),
    ).toBe('icon');
    expect(
      await kindRefusal(Buffer.from('icns\0\0\0\x10', 'latin1'), true, NONE),
    ).toBe('icon');
  });

  it('passes a PNG and a JPEG', async () => {
    expect(await kindRefusal(PNG_HEAD, true, NONE)).toBeUndefined();
    expect(await kindRefusal(JPEG_HEAD, true, NONE)).toBeUndefined();
  });

  it('passes an html document and gzip of plain text', async () => {
    expect(
      await kindRefusal(Buffer.from('<html><svg/></html>'), true, NONE),
    ).toBeUndefined();
    expect(
      await kindRefusal(gzipSync('plain text'), true, NONE),
    ).toBeUndefined();
  });

  it('decides a comment that fits inside the bound, with the svg behind it', async () => {
    const text = `<!--${'x'.repeat(KIND_SNIFF_BYTES - 200)}--><svg/>`;
    expect(await kindRefusal(Buffer.from(text), false, NONE)).toBe('svg');
  });

  it('leaves a huge leading comment undecided, and passes it with no XML or image claim', async () => {
    const head = Buffer.from(
      `<!--${'x'.repeat(KIND_SNIFF_BYTES * 2)}--><svg/>`,
    );
    expect(await kindRefusal(head, false, NONE)).toBeUndefined();
  });

  it('refuses a huge leading comment when the name says image or XML', async () => {
    const head = Buffer.from(
      `<!--${'x'.repeat(KIND_SNIFF_BYTES * 2)}--><svg/>`,
    );
    expect(await kindRefusal(head, false, { name: 'photo.png' })).toBe(
      'undecided',
    );
    expect(await kindRefusal(head, false, { name: 'doc.xml' })).toBe(
      'undecided',
    );
    expect(await kindRefusal(head, false, { contentType: 'image/webp' })).toBe(
      'undecided',
    );
    expect(
      await kindRefusal(head, false, { contentType: 'application/xml' }),
    ).toBe('undecided');
  });

  it('refuses a gzip whose inner start is a huge comment when the name says image', async () => {
    const inner = `<!--${'x'.repeat(KIND_SNIFF_BYTES * 2)}--><svg/>`;
    expect(await kindRefusal(gzipSync(inner), false, { name: 'a.jpg' })).toBe(
      'gzip-image',
    );
  });
});

describe('kindRefusal by name alone', () => {
  it.each([
    'a.svg',
    'A.SVG',
    'a.svgz',
    'x/y/Logo.Svgz',
    'a.ico',
    'a.CUR',
    'a.icns',
  ])('refuses the name %s over PNG bytes', async (name) => {
    expect(await kindRefusal(PNG_HEAD, true, { name })).toBe('name');
  });

  it('passes a PNG name over PNG bytes', async () => {
    expect(
      await kindRefusal(PNG_HEAD, true, { name: 'a.png' }),
    ).toBeUndefined();
  });
});

describe('kindRefusal by declared type alone', () => {
  it.each([
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'IMAGE/X-ICON',
    'image/vnd.microsoft.icon',
  ])('refuses the type %s over PNG bytes', async (contentType) => {
    expect(await kindRefusal(PNG_HEAD, true, { contentType })).toBe('type');
  });

  it('passes image/png and an absent type', async () => {
    expect(
      await kindRefusal(PNG_HEAD, true, { contentType: 'image/png' }),
    ).toBeUndefined();
    expect(await kindRefusal(PNG_HEAD, true, NONE)).toBeUndefined();
  });
});

describe('kindRefusal gzip claiming an image', () => {
  it('refuses gzip bytes named as an image', async () => {
    expect(await kindRefusal(gzipSync('abc'), true, { name: 'x.png' })).toBe(
      'gzip-image',
    );
  });

  it('refuses gzip bytes declared as an image type', async () => {
    expect(
      await kindRefusal(gzipSync('abc'), true, { contentType: 'image/jpeg' }),
    ).toBe('gzip-image');
  });
});

describe('kindRefusal with the picture check off (svgOnly)', () => {
  const SVG_ONLY = { svgOnly: true };

  it('refuses an svg hidden under an image name, by its bytes', async () => {
    expect(
      await kindRefusal(Buffer.from(SVG), true, {
        name: 'photo.jpg',
        ...SVG_ONLY,
      }),
    ).toBe('svg');
  });

  it('refuses an icon header under an image name', async () => {
    expect(
      await kindRefusal(Buffer.from([0x00, 0x00, 0x01, 0x00, 0, 0]), true, {
        name: 'photo.jpg',
        ...SVG_ONLY,
      }),
    ).toBe('icon');
  });

  it('stores a gzip body named as an image, which only the picture check refuses', async () => {
    expect(
      await kindRefusal(gzipSync('abc'), true, { name: 'x.png', ...SVG_ONLY }),
    ).toBeUndefined();
  });

  it('refuses a gzip-compressed svg named as an image, by its inner bytes (alpha path)', async () => {
    expect(
      await kindRefusal(gzipSync(SVG), true, { name: 'x.png', ...SVG_ONLY }),
    ).toBe('svgz');
  });

  it('refuses an svg hidden behind a huge comment under an image name', async () => {
    const head = Buffer.from(
      `<!--${'x'.repeat(KIND_SNIFF_BYTES * 2)}--><svg/>`,
    );
    const bounded = head.subarray(0, KIND_SNIFF_BYTES);
    expect(
      await kindRefusal(bounded, false, { name: 'x.png', ...SVG_ONLY }),
    ).toBe('undecided');
  });
});

describe('contentTypeOf', () => {
  it('reads a single header value, and takes the first of a repeated one', () => {
    expect(contentTypeOf({ 'content-type': 'image/png' })).toBe('image/png');
    expect(contentTypeOf({ 'content-type': ['image/gif', 'x'] })).toBe(
      'image/gif',
    );
    expect(contentTypeOf({})).toBeUndefined();
  });
});
