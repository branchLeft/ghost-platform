import { describe, expect, it } from 'vitest';
import { admitPicture } from '../../src/pictures/admit-picture.js';
import { memorySource } from '../../src/pictures/source.js';
import { fingerprintEveryPicture } from '../../src/reader/pictures-in-file.js';
import { jpeg } from '../support/picture-bytes.js';

// The bytes FF D8 FF 00 are not a JPEG: a JPEG marker follows FF D8 FF, and 00 is none. The README's known
// limit: a start of that shape after a whole picture is passed over (compressed data holds it by chance). What
// must never happen is a file that starts with it being stored with neither a refusal nor a print.

const CLAIM = { key: 'upload.bin', contentType: 'application/octet-stream' };
const NEVER = async (): Promise<never> => {
  throw new Error('the reader must not be asked about a picture that does not open');
};

describe('FF D8 FF 00 at the start of a file', () => {
  it('is refused by the admission check, by its bytes, whatever the file name says', async () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22, 0x33]);
    expect(await admitPicture(memorySource(bytes), CLAIM)).toBe(false);
    expect(
      await admitPicture(memorySource(bytes), { key: 'p.jpg', contentType: 'image/jpeg' })
    ).toBe(false);
  });

  it('is unreadable to the reader: no picture, so no print and no read of anything after it', async () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11]);
    expect(await fingerprintEveryPicture(bytes, NEVER)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });
});

describe('FF D8 FF 00 after a whole picture', () => {
  it('is passed over: the file is read as its first picture, with no second print from those bytes', async () => {
    const first = jpeg();
    const bytes = Buffer.concat([first, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11])]);
    expect(await admitPicture(memorySource(bytes), CLAIM)).toBe(true);
    const found = await fingerprintEveryPicture(bytes, async () => ({
      ok: true,
      prints: [{ hash: 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=', quality: 60 }],
    }));
    expect(found).toEqual({
      ok: true,
      prints: [{ hash: 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=', quality: 60 }],
    });
  });
});
