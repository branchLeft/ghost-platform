// Edges of the HEIF box walk, the saved-content scan and the TLS expiry check
// that their own suites do not reach.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { storedPictureBytes } = require('../../src/image-kind.js');
const { carriesFileBytes } = require('../../src/carried-bytes.js');
const { ensureTlsIdentity } = require('../../verdict-host/tls-identity');

function box(type, body, declared = 8 + body.length) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(declared, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}

const ftyp = box('ftyp', Buffer.from('heic\0\0\0\0heicmif1', 'latin1'));

function largeBox(type, body) {
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(16 + body.length));
  return box(type, Buffer.concat([size, body]), 1);
}

const joined = (...parts) => Buffer.concat(parts);

describe('a HEIF file is stored only when its boxes walk to the end', () => {
  it.each([
    ['a box with a 64-bit size', joined(ftyp, largeBox('mdat', Buffer.alloc(4)))],
    ['a last box that runs to the end', joined(ftyp, box('mdat', Buffer.alloc(4), 0))],
  ])('keeps %s', (_, bytes) => {
    expect(storedPictureBytes(bytes)).toEqual({ bytes });
  });

  it.each([
    ['a 64-bit size cut short', joined(ftyp, box('mdat', Buffer.alloc(2), 1))],
    ['a box smaller than its own header', joined(ftyp, box('mdat', Buffer.alloc(0), 4))],
    ['a box longer than the file', joined(ftyp, box('mdat', Buffer.alloc(2), 64))],
    ['an unlisted box', joined(ftyp, box('zzzz', Buffer.alloc(2)))],
    ['bytes after the last box', joined(ftyp, Buffer.from([1, 2, 3]))],
  ])('refuses %s', (_, bytes) => {
    expect(storedPictureBytes(bytes)).toEqual({ refused: true });
  });
});

describe('saved content', () => {
  it('finds a data address used as an object key', () => {
    expect(carriesFileBytes({ 'data:image/png,x': true })).toBe(true);
  });

  it('reads past a style-sheet line continuation', () => {
    expect(carriesFileBytes('da\\\nta:image/png,x')).toBe(true);
  });
});

describe('a certificate with no readable end date', () => {
  let directory;

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('is refused', () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-tls-date-'));
    const files = {
      certFile: path.join(directory, 'tls.crt'),
      keyFile: path.join(directory, 'tls.key'),
    };
    ensureTlsIdentity(files);
    vi.spyOn(Date, 'parse').mockReturnValue(Number.NaN);

    expect(() => ensureTlsIdentity(files)).toThrow('has no readable end date');
  });
});
