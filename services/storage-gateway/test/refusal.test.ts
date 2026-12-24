import { describe, expect, it } from 'vitest';
import type { RefusalCode } from '../src/contracts.js';
import { refusal, refusalBody } from '../src/refusal.js';

const CODES: RefusalCode[] = [
  'internal-error',
  'signature-refused',
  'credential-not-active',
  'credential-invalid',
  'profile-not-allowed',
  'operation-not-allowed',
  'target-malformed',
  'bucket-not-allowed',
  'key-outside-folder',
  'multipart-not-allowed',
  'rate-limited',
  'writes-disabled',
  'upstream-timeout',
  'upstream-unavailable',
  'upstream-throttled',
  'tenant-upload-limit',
  'body-too-large',
  'body-incomplete',
  'file-kind-refused',
  'picture-refused',
];

describe('refusal', () => {
  it.each(CODES)('%s has a clear message and a status that is an error', (code) => {
    const r = refusal(code);
    expect(r.code).toBe(code);
    expect(r.message.length).toBeGreaterThan(10);
    expect(r.status).toBeGreaterThanOrEqual(400);
  });

  it('answers a malformed target with 400, a policy refusal with 403, a failure with 503', () => {
    expect(refusal('target-malformed').status).toBe(400);
    expect(refusal('key-outside-folder').status).toBe(403);
    expect(refusal('internal-error').status).toBe(503);
  });

  it('renders an S3-style error body that SDK clients can parse', () => {
    expect(refusalBody(refusal('operation-not-allowed'))).toContain('<Code>AccessDenied</Code>');
    expect(refusalBody(refusal('target-malformed'))).toContain('<Code>InvalidURI</Code>');
    expect(refusalBody(refusal('internal-error'))).toContain('<Code>ServiceUnavailable</Code>');
  });

  it('answers a rate limit with the SlowDown code the SDK retries, and a write switch with a plain 503', () => {
    expect(refusal('rate-limited').status).toBe(503);
    expect(refusalBody(refusal('rate-limited'))).toContain('<Code>SlowDown</Code>');
    expect(refusal('writes-disabled').status).toBe(503);
    expect(refusalBody(refusal('writes-disabled'))).toContain('<Code>ServiceUnavailable</Code>');
  });

  it('answers a tenant at its upload cap with the SlowDown code the SDK retries', () => {
    expect(refusal('tenant-upload-limit').status).toBe(503);
    expect(refusalBody(refusal('tenant-upload-limit'))).toContain('<Code>SlowDown</Code>');
  });

  it('answers a body over the ceiling with 413 and one cut short with 400, in S3 terms', () => {
    expect(refusal('body-too-large').status).toBe(413);
    expect(refusalBody(refusal('body-too-large'))).toContain('<Code>EntityTooLarge</Code>');
    expect(refusal('body-incomplete').status).toBe(400);
    expect(refusalBody(refusal('body-incomplete'))).toContain('<Code>IncompleteBody</Code>');
  });

  it('answers the storage service being slow or busy with a status and code the SDK retries', () => {
    expect(refusal('upstream-timeout').status).toBe(504);
    expect(refusalBody(refusal('upstream-timeout'))).toContain('<Code>RequestTimeout</Code>');
    expect(refusal('upstream-throttled').status).toBe(503);
    expect(refusalBody(refusal('upstream-throttled'))).toContain('<Code>SlowDown</Code>');
    expect(refusalBody(refusal('upstream-unavailable'))).toContain(
      '<Code>ServiceUnavailable</Code>'
    );
  });
});
