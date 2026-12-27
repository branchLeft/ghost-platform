import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDsn, toOutcome } from '../../src/dsn.js';
import { signOutcomeMessageId, verifyOutcomeMessageId } from '../../src/outcomeId.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/dsn/${name}`, import.meta.url), 'utf8');

const PLAIN_ID = '<4cfbf575-9efc-4508-bc4f-e0f9314e4844.1@746e616e742d61.outcomes.invalid>';
const FULL_ID =
  '<4cfbf575-9efc-4508-bc4f-e0f9314e4844.1.0f3a9c2e71b84d56a0c3e9b2d7f41a68@746e616e742d61.outcomes.invalid>';
const MAC_KEY = 'signing-key-for-tests-0123456789abcdef';

describe('parseDsn on a MIME report', () => {
  it('reads the plain report: parts in order, original Message-ID from the third part', () => {
    const parsed = parseDsn(fixture('plain.eml'));
    expect(parsed).toMatchObject({
      originalMessageId: PLAIN_ID,
      recipients: ['reader@inbox.example'],
      action: 'failed',
      status: '5.1.1',
    });
    expect(parsed?.diagnostic).toContain('550 5.1.1');
  });

  it('reads a quoted-printable original whose Message-ID is split by a soft line break', () => {
    const parsed = parseDsn(fixture('qp-split-id.eml'));
    expect(parsed?.originalMessageId).toBe(FULL_ID);
    expect(parsed?.recipients).toEqual(['reader@inbox.example']);
  });

  it('reads a base64 original, with its part headers in the other order and the header name in lower case', () => {
    const parsed = parseDsn(fixture('base64-original.eml'));
    expect(parsed?.originalMessageId).toBe(FULL_ID);
    expect(parsed?.status).toBe('5.1.1');
  });

  it('reads a long run of blanks in a quoted-printable part once, so one message cannot stall the collector', () => {
    const report = fixture('qp-split-id.eml');
    const marker = 'MESSAGE-ID:';
    const at = report.lastIndexOf(marker);
    expect(at).toBeGreaterThan(0);
    // Blanks in the middle of a line, well inside the size the reader accepts.
    const padded = `${report.slice(0, at)}X-Pad: a${' '.repeat(200_000)}b\n${report.slice(at)}`;
    const started = performance.now();
    const parsed = parseDsn(padded);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(parsed?.originalMessageId).toBe(FULL_ID);
  });

  it.each([
    ['a header of the report itself', `X-Pad:${' '.repeat(200_000)}\rb\n`, 'From: MAILER-DAEMON'],
    ['a header of the quoted original', `X-Pad:${' '.repeat(200_000)}=0Db\n`, 'MESSAGE-ID:'],
  ])(
    'answers at once on blanks that end in a bare carriage return, in %s',
    (_where, line, before) => {
      const report = fixture('qp-split-id.eml');
      const at = report.lastIndexOf(before);
      expect(at).toBeGreaterThanOrEqual(0);
      const started = performance.now();
      parseDsn(`${report.slice(0, at)}${line}${report.slice(at)}`);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  );

  it('answers at once on a bare notification that opens an id many times on one line', () => {
    const opened = 'message-id: <\u2028'.repeat(40_000);
    const bare = `content-type: message/delivery-status\n\nAction: failed\nStatus: 5.1.1\n\n--x\n${opened}`;
    const started = performance.now();
    expect(parseDsn(bare)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each(['base64', 'quoted-printable'])(
    'reads an original sent as %s whose lines end in CRLF, as mail does',
    (encoding) => {
      const original = `From: noreply@tenant.example\r\nSubject: Hello\r\nMessage-ID: ${FULL_ID}\r\n\r\nHello.\r\n`;
      const encoded =
        encoding === 'base64'
          ? Buffer.from(original).toString('base64')
          : original.replace(/=/g, '=3D').replace(/\r\n/g, '=0D=0A');
      const report = fixture('qp-split-id.eml');
      const start = report.lastIndexOf('Content-Transfer-Encoding:');
      const parsed = parseDsn(
        `${report.slice(0, start)}Content-Transfer-Encoding: ${encoding}\n\n${encoded}\n--report-boundary-x1--\n`
      );
      expect(parsed).toMatchObject({ originalMessageId: FULL_ID, action: 'failed' });
    }
  );

  it('gives an id made by signOutcomeMessageId, which verifies for the recipient after the report is read', () => {
    const key = { id: '4cfbf575-9efc-4508-bc4f-e0f9314e4844', drainCount: 1, targetId: 'spool-a' };
    const signed = signOutcomeMessageId(key, 'reader@inbox.example', MAC_KEY);
    const raw = fixture('plain.eml').replace(PLAIN_ID, signed);
    const parsed = parseDsn(raw);
    expect(parsed?.originalMessageId).toBe(signed);
    const verified = verifyOutcomeMessageId(parsed!.originalMessageId, parsed!.recipients, MAC_KEY);
    expect(verified).toEqual({ id: key.id, drainCount: 1, targetId: 'spool-a' });
  });

  it('returns null when the Message-ID appears only in the body of the original', () => {
    expect(parseDsn(fixture('body-only-id.eml'))).toBeNull();
  });

  it('returns null for a part with an unknown Content-Transfer-Encoding', () => {
    expect(parseDsn(fixture('unknown-encoding.eml'))).toBeNull();
  });

  it('returns null for a report cut off before its closing boundary', () => {
    expect(parseDsn(fixture('cut-off.eml'))).toBeNull();
  });
});

describe('parseDsn on folded, cut-off and unread parts', () => {
  const plain = fixture('plain.eml');

  it('reads a Message-ID folded onto the line after its name', () => {
    const raw = plain.replace(`Message-ID: ${PLAIN_ID}`, `Message-ID:\n ${PLAIN_ID}`);
    expect(parseDsn(raw)?.originalMessageId).toBe(PLAIN_ID);
  });

  it('reads the Message-ID when the returned headers are cut off mid-line', () => {
    const raw = plain.replace(
      `Message-ID: ${PLAIN_ID}\n\nHello there.\n`,
      `Message-ID: ${PLAIN_ID}\nX-Some-Hea\n`
    );
    expect(parseDsn(raw)?.originalMessageId).toBe(PLAIN_ID);
  });

  it('reads the Message-ID when a line at the top of the quoted original is not a header', () => {
    const raw = plain.replace(
      'From: noreply@tenant.example\n',
      'From someone\nFrom: noreply@tenant.example\n'
    );
    expect(parseDsn(raw)?.originalMessageId).toBe(PLAIN_ID);
  });

  it('returns null when the Message-ID itself is cut in half', () => {
    const raw = plain.replace(
      `Message-ID: ${PLAIN_ID}\n\nHello there.\n`,
      'Message-ID: <4cfbf575-9efc-4508-bc4f-e0f9314e4844.1@746e61'
    );
    expect(parseDsn(raw)).toBeNull();
  });

  it('keeps a report whose text part has an encoding it does not read', () => {
    expect(parseDsn(fixture('unneeded-part-encoding.eml'))).toMatchObject({
      originalMessageId: PLAIN_ID,
      action: 'failed',
    });
  });

  it('reads a real Stalwart failure report: folded Message-ID, split again inside quoted-printable', () => {
    const parsed = parseDsn(fixture('real-stalwart-failed-report.eml'));
    expect(parsed).toMatchObject({
      originalMessageId:
        '<case-c-1cb7cc735d0b.1.59dc4297b1a958e61493457546784722@70726f6f662d73706f6f6c.outcomes.invalid>',
      recipients: ['probe@refuse.receiver.test'],
      action: 'failed',
      status: '5.1.1',
    });
  });

  it('reads a delivered 2.0.0 notification and makes it a delivered outcome', () => {
    const parsed = parseDsn(fixture('delivered.eml'));
    expect(parsed).toMatchObject({
      originalMessageId: PLAIN_ID,
      action: 'delivered',
      status: '2.0.0',
    });
    expect(toOutcome(parsed!)).toEqual({ outcome: 'delivered' });
  });
});

// Real reports from the pinned Stalwart in the delivery-notice proof (CRLF, test domains only). The proof
// signs its ids with a key made at run time, so these tests check what the reader extracts, not the MAC.
describe('parseDsn on reports the pinned Stalwart wrote', () => {
  it('reads case a: delivered to a receiver without a DSN', () => {
    const parsed = parseDsn(fixture('stalwart-case-a.eml'));
    expect(parsed).toMatchObject({
      originalMessageId:
        '<case-a-a65a012b84d6.1.88ab0ea847f3c6bbfc6cbb277ca365d2@70726f6f662d73706f6f6c.outcomes.invalid>',
      recipients: ['probe@plain.receiver.test'],
      action: 'delivered',
      status: '2.1.5',
    });
    expect(toOutcome(parsed!)).toEqual({ outcome: 'delivered' });
  });

  it('reads case b: delivered to a receiver with a DSN', () => {
    const parsed = parseDsn(fixture('stalwart-case-b.eml'));
    expect(parsed).toMatchObject({
      originalMessageId:
        '<case-b-c23fd4635601.1.5bdb0ca91331d26d42a9508fb8660637@70726f6f662d73706f6f6c.outcomes.invalid>',
      recipients: ['probe@dsn.receiver.test'],
      action: 'delivered',
      status: '2.1.5',
    });
    expect(toOutcome(parsed!)).toEqual({ outcome: 'delivered' });
  });

  it('reads case c: refused with 5.1.1, its status part quoted-printable', () => {
    const parsed = parseDsn(fixture('stalwart-case-c.eml'));
    expect(parsed).toMatchObject({
      originalMessageId:
        '<case-c-ead2655796ee.1.e1ce2959eddbe5d134053c9fd41508ce@70726f6f662d73706f6f6c.outcomes.invalid>',
      recipients: ['probe@refuse.receiver.test'],
      action: 'failed',
      status: '5.1.1',
    });
    expect(toOutcome(parsed!)).toEqual({
      outcome: 'failed',
      severity: 'permanent',
      code: 550,
      message: 'smtp;550 <probe@refuse.receiver.test>: Recipient address rejected: user unknown',
    });
  });
});
