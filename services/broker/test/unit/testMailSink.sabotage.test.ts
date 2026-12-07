/**
 * Each control of the test mail sink is proven by sabotage: the same scenario
 * runs against a copy of the real source with one protection removed (RED: the
 * harm happens) and then against the real module (GREEN: it does not).
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { Arrival } from '../../src/controlPlaneDemoProvision.js';
import * as realDivert from '../../src/testMailDivert.js';
import * as realSink from '../../src/testMailSink.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const TOKEN = 'sabotage-read-token';
const TEST_ADDRESS = 'journey-test@example.invalid';
const TEST_ARRIVAL: Arrival = {
  address: TEST_ADDRESS,
  hostname: 'k7m-vale-bright.demo-domain.example.test',
  slot: '1' as SlotName,
  passphrase: 'plum-river-ladder-47',
  expiresAt: new Date('2026-12-13T00:00:00.000Z'),
};
const CLOCK = () => Date.parse('2026-12-06T00:00:00.000Z');

describe('the arrival divert keeps a test address mail off the relay', () => {
  it('RED: with the divert removed, the relay receives the test address arrival', async () => {
    const sabotaged = await importSabotaged<typeof realDivert>('testMailDivert.ts', (src) =>
      src.replace('if (isReservedTestAddress(arrival.address)) {', 'if (false) {')
    );
    const relay: Arrival[] = [];
    const sink = new realSink.TestMailSink(CLOCK);
    const send = sabotaged.divertReservedArrival({
      sink,
      sendToProspect: async (a) => {
        relay.push(a);
      },
      log: () => undefined,
    });
    await send(TEST_ARRIVAL);
    expect(relay).toEqual([TEST_ARRIVAL]);
  });

  it('GREEN: with the real divert, the sink holds it and the relay receives nothing', async () => {
    const relay: Arrival[] = [];
    const sink = new realSink.TestMailSink(CLOCK);
    const send = realDivert.divertReservedArrival({
      sink,
      sendToProspect: async (a) => {
        relay.push(a);
      },
      log: () => undefined,
    });
    await send(TEST_ARRIVAL);
    expect(relay).toEqual([]);
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });
});

describe('the sink read gives mail only with the token, to the class, while it is held', () => {
  it('RED: with the token check removed, a wrong token reads the held mail', async () => {
    const sabotaged = await importSabotaged<typeof realSink>('testMailSink.ts', (src) =>
      src.replace('if (!sameToken(expectedToken, presentedToken)) return { status: 401 };', '')
    );
    const sink = new realSink.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    const answer = await sabotaged.answerSinkRead({
      sink,
      expectedToken: TOKEN,
      presentedToken: 'wrong',
      address: TEST_ADDRESS,
    });
    expect(answer.status).toBe(200);
  });

  it('GREEN: the real read answers 401 to a wrong token and reads nothing', async () => {
    const sink = new realSink.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    expect(
      await realSink.answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: 'wrong',
        address: TEST_ADDRESS,
      })
    ).toEqual({ status: 401 });
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });

  it('RED: with the sink class check removed, a prospect mail is held and readable', async () => {
    const sabotaged = await importSabotaged<typeof realSink>('testMailSink.ts', (src) =>
      src.replace("if (!isReservedTestAddress(address)) return 'not-reserved';", '')
    );
    const sink = new sabotaged.TestMailSink(CLOCK);
    expect(sink.put('prospect@example.com', { subject: 's', text: 'real mail' })).toBe('stored');
    expect(sink.take('prospect@example.com')).toHaveLength(1);
  });

  it('GREEN: the real sink refuses a prospect address and holds nothing for it', async () => {
    const sink = new realSink.TestMailSink(CLOCK);
    expect(sink.put('prospect@example.com', { subject: 's', text: 'real mail' })).toBe(
      'not-reserved'
    );
    expect(sink.take('prospect@example.com')).toEqual([]);
  });

  it('GREEN: the real read answers 404 for a non-class address and reads nothing', async () => {
    const sink = new realSink.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    expect(
      await realSink.answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: 'prospect@example.com',
      })
    ).toEqual({ status: 404 });
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });

  it('RED: with the retention check removed, expired mail is still answered 200', async () => {
    const sabotaged = await importSabotaged<typeof realSink>('testMailSink.ts', (src) =>
      src.replace('.filter((e) => e.expiresAtMs > now)\n      .map', '.map')
    );
    let now = CLOCK();
    const sink = new sabotaged.TestMailSink(() => now);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    now += realSink.SINK_RETENTION_MS;
    const answer = await sabotaged.answerSinkRead({
      sink,
      expectedToken: TOKEN,
      presentedToken: TOKEN,
      address: TEST_ADDRESS,
    });
    expect(answer.status).toBe(200);
  });

  it('GREEN: the real read answers 404 for expired mail', async () => {
    let now = CLOCK();
    const sink = new realSink.TestMailSink(() => now);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    now += realSink.SINK_RETENTION_MS;
    expect(
      await realSink.answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: TEST_ADDRESS,
      })
    ).toEqual({ status: 404 });
  });
});

describe('the read refuses a non-class address, answers 404 with no token, and deletes on read', () => {
  it('RED: with the class checks removed from the sink module, a prospect mail is read as 200', async () => {
    const sabotaged = await importSabotaged<typeof realSink>('testMailSink.ts', (src) =>
      src
        .replace("if (!isReservedTestAddress(address)) return 'not-reserved';", '')
        .replace('if (!isReservedTestAddress(address)) return { status: 404 };', '')
    );
    const sink = new sabotaged.TestMailSink(CLOCK);
    sink.put('prospect@example.com', { subject: 's', text: 'real mail' });
    const answer = await sabotaged.answerSinkRead({
      sink,
      expectedToken: TOKEN,
      presentedToken: TOKEN,
      address: 'prospect@example.com',
    });
    expect(answer.status).toBe(200);
  });

  it('GREEN: the real sink holds nothing for a prospect, and the read answers 404', async () => {
    const sink = new realSink.TestMailSink(CLOCK);
    sink.put('prospect@example.com', { subject: 's', text: 'real mail' });
    expect(
      await realSink.answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: 'prospect@example.com',
      })
    ).toEqual({ status: 404 });
  });

  it('RED: with the no-token guard weakened to undefined only, an empty token opens the read', async () => {
    const sabotaged = await importSabotaged<typeof realSink>('testMailSink.ts', (src) =>
      src.replace(
        "if (expectedToken === undefined || expectedToken === '') return { status: 404 };",
        'if (expectedToken === undefined) return { status: 404 };'
      )
    );
    const sink = new sabotaged.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    const answer = await sabotaged.answerSinkRead({
      sink,
      expectedToken: '',
      presentedToken: '',
      address: TEST_ADDRESS,
    });
    expect(answer.status).toBe(200);
  });

  it('GREEN: with no token configured the real read is 404 and reads nothing', async () => {
    const sink = new realSink.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    for (const expectedToken of [undefined, '']) {
      expect(
        await realSink.answerSinkRead({
          sink,
          expectedToken,
          presentedToken: expectedToken,
          address: TEST_ADDRESS,
        })
      ).toEqual({ status: 404 });
    }
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });

  it('RED: with the delete removed from take, a second take returns the same mail again', async () => {
    const sabotaged = await importSabotaged<typeof realSink>('testMailSink.ts', (src) =>
      src.replace('    this.byAddress.delete(key);', '')
    );
    const sink = new sabotaged.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
  });

  it('GREEN: the real take deletes on read, so the second read is 404', async () => {
    const sink = new realSink.TestMailSink(CLOCK);
    sink.put(TEST_ADDRESS, { subject: 's', text: 't' });
    expect(sink.take(TEST_ADDRESS)).toHaveLength(1);
    expect(sink.take(TEST_ADDRESS)).toEqual([]);
    expect(
      await realSink.answerSinkRead({
        sink,
        expectedToken: TOKEN,
        presentedToken: TOKEN,
        address: TEST_ADDRESS,
      })
    ).toEqual({ status: 404 });
  });
});
