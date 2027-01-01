// Inputs that are hostile, damaged or half there: box sizes in an AVIF,
// sealed records that cannot be read or numbered, and a host key or a partial
// file that cannot be used.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const { pdqHashOfImage, REASON } = require('../../src/pdq.js');
const {
  listSealedItems,
  openFrozenFamilies,
  stillFrozen,
  REFUSED_SUFFIX,
  COPIES_SUFFIX,
} = require('../../src/quarantine.js');
const { ScannerMetrics } = require('../../src/metrics.js');
const { ensureTlsIdentity } = require('../../verdict-host/tls-identity');
const { VerdictQueue } = require('../../verdict-host/queue.js');

let directory;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unreadable-inputs-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

function box(declaredSize, type, rest = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(declaredSize, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, rest]);
}

const moov = box(8, 'moov');
const wideFree = () => {
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(16n);
  return box(1, 'free', length);
};

describe('the box walk that looks for an image sequence', () => {
  async function still() {
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 7 + (i >> 6) * 13) % 256;
    return sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .avif()
      .toBuffer();
  }

  it('walks past a 64-bit box size to a moov box behind it', async () => {
    const result = await pdqHashOfImage(Buffer.concat([await still(), wideFree(), moov]));
    expect(result.reason).toBe(REASON.MANY_PICTURES);
  });

  it.each([
    ['a box that runs to the end of the file', box(0, 'free')],
    ['a box smaller than its own header', box(4, 'free')],
    ['a 64-bit size that is cut off', box(1, 'free')],
  ])('stops at %s, and reads no moov after it', async (_name, stop) => {
    const result = await pdqHashOfImage(Buffer.concat([await still(), stop, moov]));
    expect(result.reason).not.toBe(REASON.MANY_PICTURES);
  });
});

describe('the sealed records behind the item series', () => {
  const record = (name, body) =>
    fs.writeFileSync(path.join(directory, `${name}${REFUSED_SUFFIX}`), body);

  it('skips a record that is not an object and numbers two sealed at one moment', () => {
    const sealedAt = '2026-01-01T00:00:00.000Z';
    record('b'.repeat(64), JSON.stringify({ tier: 'two', sealedAt }));
    record('a'.repeat(64), JSON.stringify({ tier: 'two', sealedAt }));
    record('c'.repeat(64), '[]');

    const listed = listSealedItems(directory);

    expect(listed.skipped).toBe(1);
    expect(listed.items).toHaveLength(2);
  });

  it('finds no frozen family in a folder that does not exist', () => {
    expect(openFrozenFamilies(path.join(directory, 'absent'), 'owner')).toEqual([]);
  });

  it('takes nothing down on a family that is being lifted', () => {
    const file = path.join(directory, `family${COPIES_SUFFIX}`);
    fs.writeFileSync(
      file,
      JSON.stringify({ owner: 'o', copies: [], frozen: { tier: 'two' }, lifting: true })
    );
    expect(stillFrozen(file)).toBe(false);
  });

  it('writes no item lines from a source that is not a list', () => {
    const metrics = new ScannerMetrics({ tenant: null });
    metrics.setSealedItemsSource('not a function');
    expect(metrics.render()).not.toMatch(/sealed_item\{/);
    metrics.setSealedItemsSource(() => ({}));
    expect(metrics.render()).not.toMatch(/sealed_item\{/);
  });
});

describe('a host key or certificate that cannot be used', () => {
  const identity = () =>
    ensureTlsIdentity({
      certFile: path.join(directory, 'tls.crt'),
      keyFile: path.join(directory, 'tls.key'),
    });

  it('refuses a key file too large to be a key', () => {
    fs.writeFileSync(path.join(directory, 'tls.key'), Buffer.alloc(1024 * 1024), { mode: 0o600 });
    expect(identity).toThrow('is too large');
  });

  it('refuses a key it may not open', () => {
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    expect(identity).toThrow('cannot be opened');
  });

  it.each([
    ['ENOENT', /could not be written$/],
    ['EPERM', /the partial file could not be removed$/],
  ])('reports a partial file whose removal ends in %s', (code, message) => {
    vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('no'), { code });
    });
    expect(identity).toThrow(message);
  });
});

describe('a platform with no user ids', () => {
  it('uses the key it made, with no owner check', () => {
    const options = {
      certFile: path.join(directory, 'tls.crt'),
      keyFile: path.join(directory, 'tls.key'),
    };
    const first = ensureTlsIdentity(options);
    const { getuid } = process;
    process.getuid = undefined;
    try {
      expect(ensureTlsIdentity(options)).toEqual(first);
    } finally {
      process.getuid = getuid;
    }
  });
});

describe('a journal write that fails with no error code', () => {
  it('is said as unknown, for a new hash and for a verdict', () => {
    const lines = [];
    const queue = new VerdictQueue({
      journalFile: path.join(directory, 'queue.journal'),
      logger: { error: (line) => lines.push(line), info: () => {} },
    });
    queue.open();
    queue.ask('1'.repeat(64));
    const { batch } = queue.lease();
    vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('disk full');
    });

    expect(queue.ask('2'.repeat(64))).toEqual({ status: 'error' });
    queue.settle(batch, new Map([['1'.repeat(64), { classification: 'csam' }]]));

    expect(lines.filter((line) => line.endsWith('code=unknown'))).toHaveLength(2);
    queue.close();
  });
});
