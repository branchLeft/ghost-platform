import { describe, expect, it } from 'vitest';
import { amzDate, encodeObjectPath, sha256OfBytes, signV4 } from '../../src/awsSigV4.js';

// AWS's published example for PUT Object, from the Signature Version 4 header-based
// authentication guide. The keys are AWS's documentation example keys.
const EXAMPLE_ACCESS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const EXAMPLE_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';

describe('signV4', () => {
  it('reproduces the signature AWS publishes for PUT Object', () => {
    const body = Buffer.from('Welcome to Amazon S3.');
    const signed = signV4({
      method: 'PUT',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test%24file.text',
      query: '',
      headers: {
        date: 'Fri, 24 May 2013 00:00:00 GMT',
        'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      },
      payloadSha256: sha256OfBytes(body),
      region: 'us-east-1',
      service: 's3',
      accessKeyId: EXAMPLE_ACCESS_KEY,
      secretAccessKey: EXAMPLE_SECRET,
      now: new Date('2013-05-24T00:00:00Z'),
    });
    expect(signed.signature).toBe(
      '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd'
    );
    expect(signed.headers['authorization']).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, ' +
        'Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd'
    );
  });

  it('sends the host, date and payload hash it signed, and no secret', () => {
    const signed = signV4({
      method: 'PUT',
      host: 'h.example',
      path: '/b/k',
      query: '',
      headers: { 'Content-Type': '  text/plain   x ' },
      payloadSha256: sha256OfBytes(Buffer.from('x')),
      region: 'nbg1',
      service: 's3',
      accessKeyId: EXAMPLE_ACCESS_KEY,
      secretAccessKey: EXAMPLE_SECRET,
      now: new Date('2026-12-05T03:00:00.999Z'),
    });
    expect(signed.headers['host']).toBe('h.example');
    expect(signed.headers['x-amz-date']).toBe('20261205T030000Z');
    expect(signed.headers['x-amz-content-sha256']).toBe(sha256OfBytes(Buffer.from('x')));
    expect(JSON.stringify(signed)).not.toContain(EXAMPLE_SECRET);
    expect(signed.headers['authorization']).toContain('SignedHeaders=content-type;host;');
  });
});

describe('the helpers', () => {
  it('amzDate drops punctuation and fractions', () => {
    expect(amzDate(new Date('2026-12-05T03:04:05.678Z'))).toBe('20261205T030405Z');
  });

  it('encodeObjectPath keeps slashes and encodes everything outside the unreserved set', () => {
    expect(encodeObjectPath('/b/a b/c$d!(e)*f')).toBe('/b/a%20b/c%24d%21%28e%29%2Af');
    expect(encodeObjectPath('/b/p/v1/ledger.json')).toBe('/b/p/v1/ledger.json');
  });

  it('sha256OfBytes is the known digest of the empty input', () => {
    expect(sha256OfBytes(Buffer.alloc(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
  });
});
