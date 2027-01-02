// Container bytes that are a picture followed by junk or cut short. The
// hash must answer for the picture, and junk must never be read as a chunk
// that marks the picture as an animation.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { texturedPng } from '../helpers/pictures';

const require = createRequire(import.meta.url);
const { pdqHashOfImage, REASON } = require('../../src/pdq.js');

describe('a picture with bytes after its end', () => {
  it('hashes the picture when a trailing chunk claims more bytes than exist', async () => {
    const picture = await texturedPng(7);
    // A chunk after IEND whose length runs past the end of the buffer.
    const junk = Buffer.concat([
      Buffer.from([0x00, 0x00, 0xff, 0xff]),
      Buffer.from('zzzz', 'latin1'),
      Buffer.from([1, 2, 3]),
    ]);
    const result = await pdqHashOfImage(Buffer.concat([picture, junk]));

    expect(result.reason).toBeNull();
    expect(result.hashes.length).toBeGreaterThan(0);
  });

  it('does not treat a picture that is cut short as a picture of many', async () => {
    const picture = await texturedPng(8);
    const cut = picture.subarray(0, picture.length - 9);
    const result = await pdqHashOfImage(cut);

    expect(result.reason).not.toBe(REASON.MANY_PICTURES);
  });
});
