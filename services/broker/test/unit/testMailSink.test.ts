import { describe, expect, it } from 'vitest';
import {
  SINK_RETENTION_MS,
  TestMailSink,
  answerSinkRead,
  isReservedTestAddress,
} from '../../src/testMailSink.js';

const TEST_ADDRESS = 'journey-test@example.invalid';
const MAIL = {
  subject: 'Demo k7m-vale: arrival',
  text: 'Viewing passphrase: plum-river-ladder-47',
};

function clock(startMs = Date.parse('2026-12-06T00:00:00.000Z')) {
  let now = startMs;
  return {
    nowMs: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('a reserved test address is one on the .invalid top-level domain', () => {
  it.each([
    'journey-test@example.invalid',
    'JOURNEY-TEST@Example.INVALID',
    '  journey-test@example.invalid  ',
    'a.b+c_d-e@sub.domain.invalid',
  ])('accepts %s', (address) => {
    expect(isReservedTestAddress(address)).toBe(true);
  });

  it.each([
    'journey-test@example.com',
    'journey-test@example.test',
    'journey-test@invalid.com',
    'journey-test@example.invalid.example',
    'journey-test@invalid',
    '@example.invalid',
    'a@@example.invalid',
    'a b@example.invalid',
    'a"b@example.invalid',
    '',
    'not an address',
  ])('refuses %s', (address) => {
    expect(isReservedTestAddress(address)).toBe(false);
  });
});

describe('the test mail sink holds a test address mail for one hour, read once', () => {
  it('stores mail for a reserved address and gives it back once, then nothing', async () => {
    const c = clock();
    const sink = new TestMailSink(c.nowMs);
    expect(sink.put(TEST_ADDRESS, MAIL)).toBe('stored');
    expect(sink.take(TEST_ADDRESS)).toEqual([
      { subject: MAIL.subject, text: MAIL.text, receivedAt: new Date(c.nowMs()) },
    ]);
    expect(sink.take(TEST_ADDRESS)).toEqual([]);
  });

  it('refuses to store mail for an address outside the class, so nothing real is held', async () => {
    const sink = new TestMailSink(clock().nowMs);
    expect(sink.put('prospect@example.com', MAIL)).toBe('not-reserved');
    expect(sink.take('prospect@example.com')).toEqual([]);
  });

  it('drops mail older than the retention window', async () => {
    const c = clock();
    const sink = new TestMailSink(c.nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    c.advance(SINK_RETENTION_MS);
    expect(sink.take(TEST_ADDRESS)).toEqual([]);
  });

  it('keeps mail still inside the retention window', async () => {
    const c = clock();
    const sink = new TestMailSink(c.nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    c.advance(SINK_RETENTION_MS - 1);
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });

  it('retention is one hour', async () => {
    expect(SINK_RETENTION_MS).toBe(60 * 60 * 1000);
  });
});

describe('the sink read answers only with the token, a reserved address and unexpired mail', () => {
  const TOKEN = 'correct-horse-battery-staple-token';

  it('is absent (404) when no token is configured, so the route does not exist', async () => {
    const sink = new TestMailSink(clock().nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    expect(
      await answerSinkRead({
        sink,
        expectedToken: undefined,
        presentedToken: TOKEN,
        address: TEST_ADDRESS,
      })
    ).toEqual({ status: 404 });
    expect(
      await answerSinkRead({ sink, expectedToken: '', presentedToken: '', address: TEST_ADDRESS })
    ).toEqual({ status: 404 });
  });

  it('answers 401 for a missing or wrong token, and reads nothing', async () => {
    const c = clock();
    const sink = new TestMailSink(c.nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    for (const presentedToken of [undefined, '', 'wrong', TOKEN + 'x']) {
      expect(
        await answerSinkRead({ sink, expectedToken: TOKEN, presentedToken, address: TEST_ADDRESS })
      ).toEqual({ status: 401 });
    }
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });

  it('answers 404 for an address outside the class, even with the right token', async () => {
    const sink = new TestMailSink(clock().nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    expect(
      await answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: 'prospect@example.com',
      })
    ).toEqual({ status: 404 });
  });

  it('answers 404 for expired mail', async () => {
    const c = clock();
    const sink = new TestMailSink(c.nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    c.advance(SINK_RETENTION_MS);
    expect(
      await answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: TEST_ADDRESS,
      })
    ).toEqual({ status: 404 });
  });

  it('answers 200 with the mail once, and then 404 because it was read and deleted', async () => {
    const sink = new TestMailSink(clock().nowMs);
    sink.put(TEST_ADDRESS, MAIL);
    const first = await answerSinkRead({
      sink,
      expectedToken: TOKEN,
      presentedToken: TOKEN,
      address: TEST_ADDRESS,
    });
    expect(first.status).toBe(200);
    if (first.status === 200) expect(first.messages).toHaveLength(1);
    expect(
      await answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: TEST_ADDRESS,
      })
    ).toEqual({ status: 404 });
  });
});
