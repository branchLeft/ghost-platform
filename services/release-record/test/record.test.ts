import { describe, expect, it } from 'vitest';
import { RECORD_PREFIX, checkRecord, encodePayload, recordObjectKey } from '../src/record.ts';
import { RECORD, RECORD_KEY } from './helpers.ts';

const refused = (value: unknown): string => {
  const result = checkRecord(value);
  if (result.ok) throw new Error('expected a refusal');
  return result.detail;
};

describe('the release record', () => {
  it('accepts a well-formed record and returns it rebuilt', () => {
    const result = checkRecord(RECORD);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(RECORD);
  });

  it('names its object after the version and the tenant image digest, inside the folder', () => {
    expect(recordObjectKey(RECORD)).toBe(RECORD_KEY);
    expect(RECORD_KEY.startsWith(RECORD_PREFIX)).toBe(true);
  });

  it('encodes the same record to the same bytes whatever order the images were given in', () => {
    const reversed = {
      ...RECORD,
      images: {
        'ghost-tenant': RECORD.images['ghost-tenant'] as string,
        'drain-sidecar': RECORD.images['drain-sidecar'] as string,
      },
    };
    expect(encodePayload(reversed).equals(encodePayload(RECORD))).toBe(true);
  });

  it.each([
    ['not an object', 'a string'],
    ['an array', []],
    ['a field it does not know', { ...RECORD, extra: 1 }],
    ['a missing field', { ...RECORD, acceptedAt: undefined }],
    ['another schema', { ...RECORD, schema: 'release-record/v2' }],
    ['a ghost version that is not a plain tag', { ...RECORD, ghostVersion: 'v6.66' }],
    ['a pre-release ghost version', { ...RECORD, ghostVersion: 'v6.66.0-rc1' }],
    ['no images', { ...RECORD, images: {} }],
    ['images that are not an object', { ...RECORD, images: ['x'] }],
    ['no tenant image', { ...RECORD, images: { 'drain-sidecar': `sha256:${'b'.repeat(64)}` } }],
    [
      'a digest that is not sha256 and 64 hex',
      { ...RECORD, images: { 'ghost-tenant': 'sha256:abc' } },
    ],
    ['a digest by tag', { ...RECORD, images: { 'ghost-tenant': 'latest' } }],
    ['an upper-case digest', { ...RECORD, images: { 'ghost-tenant': `sha256:${'A'.repeat(64)}` } }],
    [
      'an image name that is not plain',
      {
        ...RECORD,
        images: {
          'ghost-tenant': RECORD.images['ghost-tenant'],
          '../x': RECORD.images['ghost-tenant'],
        },
      },
    ],
    [
      'too many images',
      {
        ...RECORD,
        images: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [
            i === 0 ? 'ghost-tenant' : `img-${i}`,
            RECORD.images['ghost-tenant'],
          ])
        ),
      },
    ],
    ['an http link', { ...RECORD, releaseNotesUrl: 'http://example.test/notes' }],
    ['a link that is not a link', { ...RECORD, releaseNotesUrl: 'not a link' }],
    [
      'a link with credentials',
      { ...RECORD, releaseNotesUrl: 'https://user:pw@example.test/notes' },
    ],
    ['a link with whitespace', { ...RECORD, releaseNotesUrl: 'https://example.test/a b' }],
    [
      'a link that is too long',
      { ...RECORD, releaseNotesUrl: `https://example.test/${'a'.repeat(2048)}` },
    ],
    ['an empty link', { ...RECORD, releaseNotesUrl: '' }],
    ['a time with a zone offset', { ...RECORD, acceptedAt: '2026-12-03T10:15:00+01:00' }],
    ['a time with fractions', { ...RECORD, acceptedAt: '2026-12-03T10:15:00.000Z' }],
    ['a date that does not exist', { ...RECORD, acceptedAt: '2026-02-31T10:15:00Z' }],
    ['a time that is not a string', { ...RECORD, acceptedAt: 1764756900 }],
  ])('refuses %s', (_name, value) => {
    expect(refused(value).length).toBeGreaterThan(0);
  });
});
