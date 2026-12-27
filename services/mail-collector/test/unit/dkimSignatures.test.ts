import { describe, expect, it } from 'vitest';
import { dkimSignatures } from '../../docker-proof/delivery-notice/dkimSignatures.js';

const SIGNATURE =
  'DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=sites.proof.test; s=proof;\r\n' +
  ' h=from:to:subject; bh=AAAA; b=BBBB\r\n';

const HEADERS =
  'From: noreply@herald.sites.proof.test\r\n' +
  'To: probe@plain.receiver.test\r\n' +
  'Subject: a site message\r\n';

const BODY = '\r\nDKIM-Signature: v=1; d=body.example; this line is body text\r\n';

describe('dkimSignatures', () => {
  it('finds one signature and its d= domain, unfolded across its continuation line', () => {
    expect(dkimSignatures(SIGNATURE + HEADERS + BODY)).toEqual({
      count: 1,
      domains: ['sites.proof.test'],
    });
  });

  it('answers two for a message whose signature header is repeated', () => {
    expect(dkimSignatures(SIGNATURE + SIGNATURE + HEADERS + BODY).count).toBe(2);
  });

  it('answers none for a message with the signature header taken out', () => {
    expect(dkimSignatures(HEADERS + BODY)).toEqual({ count: 0, domains: [] });
  });

  it('ignores a DKIM-Signature line in the body, past the blank line', () => {
    expect(dkimSignatures(HEADERS + BODY).count).toBe(0);
  });

  it('matches the header name in any case, and reads LF line endings as well as CRLF', () => {
    const lf =
      'dkim-signature: v=1; d=sites.proof.test; s=proof; b=X\n' + HEADERS.replace(/\r/g, '');
    expect(dkimSignatures(lf)).toEqual({ count: 1, domains: ['sites.proof.test'] });
  });

  it('gives null, not a neighbouring tag, where a signature has no d= tag', () => {
    expect(dkimSignatures('DKIM-Signature: v=1; subd=other.example; s=proof\r\n\r\n')).toEqual({
      count: 1,
      domains: [null],
    });
  });
});
