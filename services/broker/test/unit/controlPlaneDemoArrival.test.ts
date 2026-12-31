import { describe, expect, it } from 'vitest';
import type { EmailAddress, SlotName } from '@branchleft/ghost-platform-render-core';
import {
  ArrivalRefusedError,
  classifyArrivalAddress,
  createSendArrival,
  type SendArrivalDeps,
} from '../../src/controlPlaneDemoArrival.js';
import type { Arrival } from '../../src/controlPlaneDemoProvision.js';
import { TestMailSink, type MailSinkStore, type PutResult } from '../../src/testMailSink.js';

const OWNER = 'owner-review@example.invalid' as EmailAddress;
const NOW = () => Date.parse('2026-12-07T00:00:00.000Z');
const BASE = {
  hostname: 'k7m-vale-bright.demo-domain.example.test',
  slot: '3' as SlotName,
  passphrase: 'plum-river-ladder-47',
  expiresAt: new Date('2026-12-14T00:00:00.000Z'),
};
const TEST_ARRIVAL: Arrival = { ...BASE, address: 'journey-test@example.invalid' };
const PROSPECT_ARRIVAL: Arrival = { ...BASE, address: 'prospect@example.com' };

function rig(
  options: {
    realMailer?: boolean;
    ownerFails?: boolean;
    realFails?: boolean;
    acceptsProspect?: ((address: string) => boolean) | undefined;
    trustOf?: ((hostname: string) => 'trusted' | 'untrusted' | undefined) | undefined;
  } = {}
) {
  const {
    realMailer = true,
    ownerFails = false,
    realFails = false,
    acceptsProspect = () => true,
    trustOf = () => 'trusted',
  } = options;
  const order: string[] = [];
  const ownerMail: { to: string; text: string }[] = [];
  const realMail: Arrival[] = [];
  const logs: string[] = [];
  const sink = new TestMailSink(NOW);
  const deps: SendArrivalDeps = {
    sink,
    ownerCopy: {
      ownerEmail: OWNER,
      log: (line) => logs.push(line),
      mailer: {
        send: async (mail) => {
          if (ownerFails) throw new Error('owner relay down');
          order.push('owner');
          ownerMail.push(mail);
        },
      },
    },
    ...(realMailer
      ? {
          sendToProspect: async (arrival: Arrival) => {
            if (realFails) throw new Error('relay refused');
            order.push('real');
            realMail.push(arrival);
          },
          acceptsProspect,
          trustOf,
        }
      : {}),
    log: (line) => logs.push(line),
  };
  return { send: createSendArrival(deps), sink, order, ownerMail, realMail, logs };
}

describe('classifyArrivalAddress', () => {
  it('names the reserved class, a real address, and what is neither', () => {
    expect(classifyArrivalAddress('journey-test@example.invalid')).toBe('reserved');
    expect(classifyArrivalAddress(' Journey-Test@Example.INVALID ')).toBe('reserved');
    expect(classifyArrivalAddress('prospect@example.com')).toBe('real');
    expect(classifyArrivalAddress('john.invalid@example.com')).toBe('real');
  });

  it.each([
    ['two addresses', 'x@example.invalid, y@example.com'],
    ['two addresses without a space', 'x@example.invalid;y@example.com'],
    ['a display name', 'Name <y@example.com>'],
    ['a quoted local part', '"a@b"@example.com'],
    ['no at sign', 'example.com'],
    ['two at signs', 'a@b@example.com'],
    ['an empty domain label', 'a@example..com'],
    ['a .invalid address the sink would not hold', 'a!b@example.invalid'],
    ['a .invalid address with an uppercase and a bang', 'A!B@Example.INVALID'],
  ])('refuses %s', (_name, address) => {
    expect(classifyArrivalAddress(address)).toBe('refused');
  });
});

describe('a real address is sent only when it is accepted', () => {
  it('refuses a listed-off address (acceptsProspect says false) before the owner copy: nothing is sent or held', async () => {
    const { send, sink, order, ownerMail, realMail } = rig({ acceptsProspect: () => false });
    const failure = await send(PROSPECT_ARRIVAL).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(ArrivalRefusedError);
    expect((failure as ArrivalRefusedError).reason).toBe('not-accepted');
    expect(order).toEqual([]);
    expect(ownerMail).toEqual([]);
    expect(realMail).toEqual([]);
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
  });

  it('refuses when acceptsProspect is missing: missing means nobody', async () => {
    const { deps, realMail, ownerMail } = rigWithout();
    const failure = await createSendArrival(deps)(PROSPECT_ARRIVAL).then(
      () => undefined,
      (error: unknown) => error
    );
    expect((failure as ArrivalRefusedError).reason).toBe('not-accepted');
    expect(ownerMail).toEqual([]);
    expect(realMail).toEqual([]);
  });

  it('passes acceptsProspect the address trimmed and in lower case, and sends when it says true', async () => {
    const seen: string[] = [];
    const { send, order, realMail } = rig({
      acceptsProspect: (address) => {
        seen.push(address);
        return true;
      },
    });
    await send({ ...PROSPECT_ARRIVAL, address: '  Prospect@Example.COM ' });
    expect(seen).toEqual(['prospect@example.com']);
    expect(order).toEqual(['owner', 'real']);
    expect(realMail).toHaveLength(1);
  });

  it('never asks acceptsProspect about a reserved test address', async () => {
    const seen: string[] = [];
    const { send, sink } = rig({
      acceptsProspect: (address) => {
        seen.push(address);
        return false;
      },
    });
    await send(TEST_ARRIVAL);
    expect(seen).toEqual([]);
    expect(sink.take(TEST_ARRIVAL.address)).toHaveLength(2);
  });
});

function rigWithout() {
  const realMail: Arrival[] = [];
  const ownerMail: string[] = [];
  const deps: SendArrivalDeps = {
    sink: new TestMailSink(NOW),
    ownerCopy: {
      ownerEmail: OWNER,
      log: () => undefined,
      mailer: {
        send: async (mail) => {
          ownerMail.push(mail.text);
        },
      },
    },
    sendToProspect: async (arrival: Arrival) => {
      realMail.push(arrival);
    },
    log: () => undefined,
  };
  return { deps, realMail, ownerMail };
}

describe('the production sendArrival', () => {
  it('holds a reserved test address and its owner copy in the sink, and mails the owner nothing', async () => {
    const { send, sink, order, ownerMail, realMail } = rig();
    await send(TEST_ARRIVAL);
    expect(realMail).toEqual([]);
    expect(order).toEqual([]);
    expect(ownerMail).toEqual([]);
    const held = sink.take(TEST_ARRIVAL.address);
    expect(held).toHaveLength(2);
    // The owner's copy is held first, then the arrival.
    expect(held[0]?.text).toContain(`Viewing passphrase: ${BASE.passphrase}`);
    expect(held[1]?.text).toContain(`hostname=${BASE.hostname}`);
    expect(held[1]?.text).toContain(`passphrase=${BASE.passphrase}`);
  });

  it('copies a prospect arrival to the owner first and sends it, with the owner copy still mailed to the owner', async () => {
    const { send, order, ownerMail } = rig();
    await send(PROSPECT_ARRIVAL);
    expect(ownerMail).toHaveLength(1);
    expect(ownerMail[0]?.to).toBe(OWNER);
    expect(ownerMail[0]?.text).toContain(BASE.passphrase);
    expect(order).toEqual(['owner', 'real']);
  });

  it('sends a prospect address to the real mailer after the owner copy, and holds nothing in the sink', async () => {
    const { send, sink, order, realMail } = rig();
    await send(PROSPECT_ARRIVAL);
    expect(order).toEqual(['owner', 'real']);
    expect(realMail).toEqual([PROSPECT_ARRIVAL]);
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
    expect(sink.take(' PROSPECT@example.com')).toEqual([]);
  });

  it('refuses a prospect address when no real mail path exists: nothing is mailed to anyone or held', async () => {
    const { send, sink, order, ownerMail } = rig({ realMailer: false });
    const failure = await send(PROSPECT_ARRIVAL).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(ArrivalRefusedError);
    expect((failure as ArrivalRefusedError).reason).toBe('no-real-mailer');
    expect(order).toEqual([]);
    expect(ownerMail).toEqual([]);
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
  });

  it('still holds a reserved address when no real mail path exists', async () => {
    const { send, sink } = rig({ realMailer: false });
    await send(TEST_ARRIVAL);
    expect(sink.take(TEST_ARRIVAL.address)).toHaveLength(2);
  });

  it.each([
    'journey-test@example.invalid, prospect@example.com',
    'prospect@example.com,journey-test@example.invalid',
    'a!b@example.invalid',
  ])('refuses %s before anything is sent or held', async (address) => {
    const { send, sink, order, ownerMail, realMail } = rig();
    const failure = await send({ ...TEST_ARRIVAL, address }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(ArrivalRefusedError);
    expect((failure as ArrivalRefusedError).reason).toBe('address');
    expect(order).toEqual([]);
    expect(ownerMail).toEqual([]);
    expect(realMail).toEqual([]);
    expect(sink.take('journey-test@example.invalid')).toEqual([]);
  });

  it('does not send the arrival when the owner copy fails: the prospect is never given a passphrase the owner lacks', async () => {
    const { send, sink, realMail } = rig({ ownerFails: true });
    await expect(send(PROSPECT_ARRIVAL)).rejects.toThrow('owner copy for slot 3 was not sent');
    expect(realMail).toEqual([]);
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
  });

  it('does not send a test arrival when its owner copy is not held in the sink', async () => {
    const sink = new TestMailSink(NOW);
    const refusingSink: MailSinkStore = {
      put: async (): Promise<PutResult> => 'not-reserved',
      take: (address) => sink.take(address),
    };
    const realMail: Arrival[] = [];
    const send = createSendArrival({
      sink: refusingSink,
      ownerCopy: {
        ownerEmail: OWNER,
        log: () => undefined,
        mailer: { send: async () => undefined },
      },
      sendToProspect: async (arrival) => {
        realMail.push(arrival);
      },
      log: () => undefined,
    });
    await expect(send(TEST_ARRIVAL)).rejects.toThrow('owner copy for slot 3 was not sent');
    expect(realMail).toEqual([]);
    expect(sink.take(TEST_ARRIVAL.address)).toEqual([]);
  });

  it('propagates a real mailer failure, so the attempt fails, and holds nothing', async () => {
    const { send, sink } = rig({ realFails: true });
    await expect(send(PROSPECT_ARRIVAL)).rejects.toThrow('relay refused');
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
  });

  it('logs neither an address nor the passphrase', async () => {
    const { send, logs } = rig();
    await send(TEST_ARRIVAL);
    await send(PROSPECT_ARRIVAL);
    await send({ ...PROSPECT_ARRIVAL, address: 'a, b@example.com' }).catch(() => undefined);
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain(BASE.passphrase);
      expect(line).not.toContain('example.invalid');
      expect(line).not.toContain('example.com');
    }
  });
});

describe('an untrusted trial sends nothing to a real prospect', () => {
  it('refuses with the untrusted reason before the owner copy: nothing is sent or held', async () => {
    const { send, sink, order, ownerMail, realMail, logs } = rig({ trustOf: () => 'untrusted' });
    await expect(send(PROSPECT_ARRIVAL)).rejects.toMatchObject({ reason: 'untrusted-trial' });
    expect(order).toEqual([]);
    expect(ownerMail).toEqual([]);
    expect(realMail).toEqual([]);
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
    expect(logs.some((line) => line.includes('untrusted'))).toBe(true);
  });
});
