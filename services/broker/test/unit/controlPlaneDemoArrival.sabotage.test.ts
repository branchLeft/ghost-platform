/**
 * Each control of the production `sendArrival` is proven by sabotage: the same
 * scenario runs against a copy of the real source with one protection removed
 * (RED: the harm happens) and then against the real module (GREEN: it does not).
 *
 * The two properties that matter: a reserved test address never reaches real
 * mail, and a non-reserved address never reaches the sink. The sink also refuses
 * a non-reserved address itself (proved in testMailSink.sabotage.test.ts), so the
 * sink here is a spy that records every `put` call: a call is the harm, whether or
 * not the real sink would then have refused it.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { EmailAddress, SlotName } from '@branchleft/ghost-platform-render-core';
import * as real from '../../src/controlPlaneDemoArrival.js';
import type { Arrival } from '../../src/controlPlaneDemoProvision.js';
import { TestMailSink } from '../../src/testMailSink.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const BASE = {
  hostname: 'k7m-vale-bright.demo-domain.example.test',
  slot: '3' as SlotName,
  passphrase: 'plum-river-ladder-47',
  expiresAt: new Date('2026-12-14T00:00:00.000Z'),
};
const TEST_ARRIVAL: Arrival = { ...BASE, address: 'journey-test@example.invalid' };
const PROSPECT_ARRIVAL: Arrival = { ...BASE, address: 'prospect@example.com' };
const MIXED_ARRIVAL: Arrival = {
  ...BASE,
  address: 'journey-test@example.invalid, prospect@example.com',
};

class SpySink extends TestMailSink {
  readonly puts: string[] = [];
  override put(address: string, mail: { subject: string; text: string }) {
    this.puts.push(address);
    return super.put(address, mail);
  }
}

const ACCEPTANCE_REFUSAL =
  "if (kind === 'real' && deps.acceptsProspect?.(arrival.address.trim().toLowerCase()) !== true) {";

function rig(withRealMailer = true) {
  const realMail: Arrival[] = [];
  const ownerMail: string[] = [];
  const sink = new SpySink(() => Date.parse('2026-12-07T00:00:00.000Z'));
  const deps: real.SendArrivalDeps = {
    sink,
    ownerCopy: {
      ownerEmail: 'owner-review@example.invalid' as EmailAddress,
      log: () => undefined,
      mailer: {
        send: async (mail) => {
          ownerMail.push(mail.text);
        },
      },
    },
    ...(withRealMailer
      ? {
          sendToProspect: async (arrival: Arrival) => {
            realMail.push(arrival);
          },
          acceptsProspect: () => true,
          trustOf: () => 'trusted',
        }
      : {}),
    log: () => undefined,
  };
  return { deps, sink, realMail, ownerMail };
}

describe('a reserved test address never reaches real mail', () => {
  it('RED: with the divert bypassed, the real mailer receives the test address arrival', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src.replace('await divert(arrival);', 'await toProspect(arrival);')
    );
    const { deps, sink, realMail } = rig();
    await sabotaged.createSendArrival(deps)(TEST_ARRIVAL);
    expect(realMail).toEqual([TEST_ARRIVAL]);
    // Only the owner's copy reaches the sink; the arrival never does.
    expect(sink.puts).toEqual([TEST_ARRIVAL.address]);
  });

  it('GREEN: with the real module, the sink holds it and the real mailer receives nothing', async () => {
    const { deps, sink, realMail } = rig();
    await real.createSendArrival(deps)(TEST_ARRIVAL);
    expect(realMail).toEqual([]);
    expect(sink.puts).toEqual([TEST_ARRIVAL.address, TEST_ARRIVAL.address]);
    expect(sink.take(TEST_ARRIVAL.address)).toHaveLength(2);
  });
});

describe('a reserved test address never reaches the owner mailbox', () => {
  it('RED: with the owner copy diverted to the owner mailbox, the test run mails the owner', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src.replace(
        'copyPassphraseToOwner(ownerCopyFor(deps, arrival, kind),',
        'copyPassphraseToOwner(deps.ownerCopy,'
      )
    );
    const { deps, ownerMail } = rig();
    await sabotaged.createSendArrival(deps)(TEST_ARRIVAL);
    expect(ownerMail).toHaveLength(1);
  });

  it('GREEN: with the real module, the owner is mailed nothing for a test run', async () => {
    const { deps, ownerMail } = rig();
    await real.createSendArrival(deps)(TEST_ARRIVAL);
    expect(ownerMail).toEqual([]);
  });
});

describe('a non-reserved address never reaches the sink', () => {
  it('RED: with every arrival sent to the sink, a prospect address is put there', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src.replace(
        'await divert(arrival);',
        "deps.sink.put(arrival.address, { subject: 's', text: arrival.passphrase });"
      )
    );
    const { deps, sink } = rig();
    await sabotaged.createSendArrival(deps)(PROSPECT_ARRIVAL);
    expect(sink.puts).toEqual([PROSPECT_ARRIVAL.address]);
  });

  it('GREEN: with the real module, a prospect address goes to the real mailer and the sink is never called', async () => {
    const { deps, sink, realMail } = rig();
    await real.createSendArrival(deps)(PROSPECT_ARRIVAL);
    expect(realMail).toEqual([PROSPECT_ARRIVAL]);
    expect(sink.puts).toEqual([]);
  });
});

describe('an address that is not one plain address is refused', () => {
  it('RED: with the refusal removed, a reserved address with a real one beside it reaches the real mailer', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src.replace("if (kind === 'refused') {", 'if (false as boolean) {')
    );
    const { deps, realMail } = rig();
    await sabotaged.createSendArrival(deps)(MIXED_ARRIVAL);
    expect(realMail).toEqual([MIXED_ARRIVAL]);
  });

  it('GREEN: with the real module, it is refused and nothing is sent or held', async () => {
    const { deps, sink, realMail, ownerMail } = rig();
    await expect(real.createSendArrival(deps)(MIXED_ARRIVAL)).rejects.toBeInstanceOf(
      real.ArrivalRefusedError
    );
    expect(realMail).toEqual([]);
    expect(ownerMail).toEqual([]);
    expect(sink.puts).toEqual([]);
  });
});

describe('a prospect nobody listed is refused', () => {
  it('RED: with the acceptance refusal removed, the unlisted prospect is mailed', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src.replace(ACCEPTANCE_REFUSAL, 'if (false as boolean) {')
    );
    const { deps, realMail } = rig();
    await sabotaged.createSendArrival({ ...deps, acceptsProspect: () => false })(PROSPECT_ARRIVAL);
    expect(realMail).toEqual([PROSPECT_ARRIVAL]);
  });

  it('GREEN: with the real module, nothing is sent and the owner is not copied', async () => {
    const { deps, realMail, ownerMail } = rig();
    const send = real.createSendArrival({ ...deps, acceptsProspect: () => false });
    await expect(send(PROSPECT_ARRIVAL)).rejects.toBeInstanceOf(real.ArrivalRefusedError);
    expect(realMail).toEqual([]);
    expect(ownerMail).toEqual([]);
  });
});

describe('with no real mail path, a prospect address is refused', () => {
  it('RED: with every refusal of it removed, the arrival resolves and nothing was mailed', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src
        .replace(
          "if (kind === 'real' && deps.sendToProspect === undefined) {",
          'if (false as boolean) {'
        )
        .replace(ACCEPTANCE_REFUSAL, 'if (false as boolean) {')
        .replace(
          'deps.sendToProspect ?? refuseReal',
          'deps.sendToProspect ?? (async () => undefined)'
        )
    );
    const { deps, realMail } = rig(false);
    await sabotaged.createSendArrival(deps)(PROSPECT_ARRIVAL);
    // It resolved: the demo would go LIVE with a passphrase nobody was sent.
    expect(realMail).toEqual([]);
  });

  it('GREEN: with the real module, it throws and the owner is not copied either', async () => {
    const { deps, realMail, ownerMail } = rig(false);
    await expect(real.createSendArrival(deps)(PROSPECT_ARRIVAL)).rejects.toBeInstanceOf(
      real.ArrivalRefusedError
    );
    expect(realMail).toEqual([]);
    expect(ownerMail).toEqual([]);
  });
});

describe('a prospect on an untrusted trial is refused', () => {
  it('RED: with the trust refusal removed, an untrusted trial mails a real prospect', async () => {
    const sabotaged = await importSabotaged<typeof real>('controlPlaneDemoArrival.ts', (src) =>
      src.replace(
        "if (kind === 'real' && deps.trustOf?.(arrival.hostname) !== 'trusted') {",
        'if (false as boolean) {'
      )
    );
    const { deps, realMail } = rig();
    await sabotaged.createSendArrival({ ...deps, trustOf: () => 'untrusted' })(PROSPECT_ARRIVAL);
    expect(realMail).toEqual([PROSPECT_ARRIVAL]);
  });

  it('GREEN: with the real module, an untrusted trial sends nothing and the owner is not copied', async () => {
    const { deps, realMail, ownerMail } = rig();
    const send = real.createSendArrival({ ...deps, trustOf: () => 'untrusted' });
    await expect(send(PROSPECT_ARRIVAL)).rejects.toBeInstanceOf(real.ArrivalRefusedError);
    expect(realMail).toEqual([]);
    expect(ownerMail).toEqual([]);
  });

  it('GREEN: a trusted trial still sends to the prospect', async () => {
    const { deps, realMail } = rig();
    await real.createSendArrival({ ...deps, trustOf: () => 'trusted' })(PROSPECT_ARRIVAL);
    expect(realMail).toEqual([PROSPECT_ARRIVAL]);
  });
});
