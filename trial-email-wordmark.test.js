// The trial emails embed the PublicPress wordmark as an inline PNG, decoded
// from TRIAL_EMAIL_WORDMARK_PNG_BASE64 in portal/apps/src/lifecycle/. A bad
// paste of that constant (a truncated line, a dropped character, a PNG that is
// really a different image) sends a broken or wrong logo to every trial
// visitor without anything failing loudly. These checks read the source text
// and decode the bytes, so they need no build and no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = import.meta.dirname;
const WORDMARK_SOURCE = path.join(
  ROOT,
  'portal/apps/src/lifecycle/trialEmailWordmark.ts',
);
const EMAILS_SOURCE = path.join(
  ROOT,
  'portal/apps/src/lifecycle/trialEmails.ts',
);
const EXPORT_NAME = 'TRIAL_EMAIL_WORDMARK_PNG_BASE64';
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const BASE64_LITERAL = /=\s*\n?\s*'([A-Za-z0-9+/]+={0,2})'/;

function wordmarkBytes() {
  const source = fs.readFileSync(WORDMARK_SOURCE, 'utf8');
  const exportAt = source.indexOf(`export const ${EXPORT_NAME}`);
  assert.ok(exportAt >= 0, `${WORDMARK_SOURCE} must export ${EXPORT_NAME}`);
  const literal = BASE64_LITERAL.exec(source.slice(exportAt));
  assert.ok(literal, `${EXPORT_NAME} must be a single base64 string literal`);
  return Buffer.from(literal[1], 'base64');
}

test('the wordmark constant decodes to a PNG file', () => {
  const bytes = wordmarkBytes();
  assert.ok(
    bytes.length > 8 + 8,
    'decoded wordmark must be longer than a PNG header',
  );
  assert.deepEqual(
    bytes.subarray(0, 8),
    PNG_SIGNATURE,
    'decoded wordmark must start with the PNG signature',
  );
  assert.equal(
    bytes.subarray(12, 16).toString('latin1'),
    'IHDR',
    'the first PNG chunk must be IHDR',
  );
});

test('the wordmark is the 654x132 image the module documents', () => {
  const bytes = wordmarkBytes();
  assert.equal(bytes.readUInt32BE(16), 654, 'PNG width must be 654 pixels');
  assert.equal(bytes.readUInt32BE(20), 132, 'PNG height must be 132 pixels');
});

test('the wordmark keeps the 218x44 display aspect ratio the module documents', () => {
  const bytes = wordmarkBytes();
  const ratio = bytes.readUInt32BE(16) / bytes.readUInt32BE(20);
  const displayRatio = 218 / 44;
  assert.ok(
    Math.abs(ratio - displayRatio) < 0.01,
    `width/height ${ratio.toFixed(3)} must match the 218x44 display ratio ${displayRatio.toFixed(3)}`,
  );
});

test('the trial emails attach the wordmark constant as a decoded base64 buffer', () => {
  const source = fs.readFileSync(EMAILS_SOURCE, 'utf8');
  assert.match(
    source,
    new RegExp(
      `import \\{ ${EXPORT_NAME} \\} from '\\./trialEmailWordmark\\.js';`,
    ),
    'trialEmails.ts must import the wordmark constant from its module',
  );
  assert.match(
    source,
    new RegExp(`Buffer\\.from\\(${EXPORT_NAME}, 'base64'\\)`),
    'trialEmails.ts must decode the constant as base64 into the attachment content',
  );
});
