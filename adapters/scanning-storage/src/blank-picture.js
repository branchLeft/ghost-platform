'use strict';

// The picture a copy's path answers with when a takedown could not remove
// the copy: a fixed 1 by 1 PNG, the same bytes everywhere. It is written
// only after the copy has been sealed, it is never a verdict's subject, it is
// never sealed as evidence, and it is never entered in a copy ledger.
const BLANK_PICTURE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC';

// SHA-256 of the decoded bytes. The unit tests check the bytes against it.
const BLANK_PICTURE_SHA256 = '9853e99cb7e9817f7ee8b6fb9ade7c8e023d2520647034a098f7f85ed81e9cb0';

// A new buffer on each call, so no caller can change the shared bytes.
function blankPicture() {
  return Buffer.from(BLANK_PICTURE_BASE64, 'base64');
}

module.exports = { blankPicture, BLANK_PICTURE_SHA256 };
