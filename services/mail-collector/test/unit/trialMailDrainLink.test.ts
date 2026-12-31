import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime, type CollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import { createDemoCeilings } from '../../src/demoCeilings.js';
import { createDemoContainment, descriptorOwnerRecipients } from '../../src/demoContainment.js';
import { createDeliveryClient } from '../../src/deliveryClient.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createDroppedOutcomes } from '../../src/droppedOutcomes.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtpSink.js';
import { DRAIN_TOKEN, countingThrottle, settle, until } from '../helpers/loopHarness.js';

/**
 * The whole link for trial mail: a spool offers one trusted SMTP message and
 * one untrusted message; the collector's drain, the demo containment and the
 * real authenticated SMTP delivery client run together, with the SMTP sink
 * standing in for mx1. The trusted one reaches the sink exactly once; the
 * untrusted one never does and is reported back to its spool as failed.
 */

const OWNER_T = 'trial-owner@example.com';
const OWNER_U = 'untrusted-owner@example.com';

// The shim marks a message `smtp` only when it came through the SMTP front door.
type SpoolMessage = QueuedMessage & { smtp?: true };

describe('trial mail drain: the whole link', () => {
  let trustedShim: FakeShimServer;
  let untrustedShim: FakeShimServer;
  let sink: SmtpSink;
  let runtime: CollectorRuntime | undefined;
  let logLines: string[];

  beforeEach(async () => {
    trustedShim = new FakeShimServer(DRAIN_TOKEN);
    untrustedShim = new FakeShimServer(DRAIN_TOKEN);
    trustedShim.outcomesEnabled = true;
    untrustedShim.outcomesEnabled = true;
    logLines = [];
    sink = await startSmtpSink('collector', 'sink-secret');
  });

  afterEach(async () => {
    await runtime?.stop();
    runtime = undefined;
    await trustedShim.close();
    await untrustedShim.close();
    await sink.close();
  });

  it('sends a trusted trial SMTP message once to its recipient, and refuses an untrusted trial stranger', async () => {
    const trustedUrl = await trustedShim.listen();
    const untrustedUrl = await untrustedShim.listen();

    const trusted: SpoolMessage = {
      id: 'trusted-1',
      domain: 'demo.example',
      emailId: null,
      from: 'admin@demo.example',
      to: 'invitee@example.org',
      subject: 'Invitation',
      html: '<p>hi</p>',
      text: 'hi',
      headers: {},
      smtp: true,
    };
    const untrusted: SpoolMessage = {
      id: 'untrusted-1',
      domain: 'demo.example',
      emailId: null,
      from: 'admin@demo.example',
      to: 'stranger@example.org',
      subject: 'Invitation',
      html: '<p>hi</p>',
      text: 'hi',
      headers: {},
      smtp: true,
    };
    trustedShim.enqueue(trusted);
    untrustedShim.enqueue(untrusted);

    const drainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const log = createLogger((line) => logLines.push(line));
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    runtime = createCollectorRuntime({
      store: createFakeTargetStore([
        {
          id: 'trial-t',
          baseUrl: trustedUrl,
          route: 'mx1',
          demo: true,
          sendingDomain: 'demo.example',
          senderLocalPart: 'trial-t-own',
          ownerEmail: OWNER_T,
          mailTrust: 'trusted',
        },
        {
          id: 'trial-u',
          baseUrl: untrustedUrl,
          route: 'mx1',
          demo: true,
          sendingDomain: 'demo.example',
          senderLocalPart: 'trial-u-own',
          ownerEmail: OWNER_U,
          mailTrust: 'untrusted',
        },
      ]),
      drainClient,
      droppedOutcomes: createDroppedOutcomes({ client: drainClient, log, retryMs: 30 }),
      deliveryClient,
      enforceHeaderFrom: true,
      demoContainment: createDemoContainment({
        recipients: descriptorOwnerRecipients,
        ceilings: createDemoCeilings({
          estateCeiling: { transactional: 100, bulk: 100 },
          defaultSlotCeiling: { transactional: 100, bulk: 100 },
          windowMs: 60_000,
        }),
        trustedCeiling: 100,
      }),
      throttle: countingThrottle(),
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log,
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();

    // The trusted message reaches the SMTP sink, once, with the slot's own sender.
    const received = await sink.waitForCount(1);
    await until(() => trustedShim.ackRequests.flat().some((a) => a.id === 'trusted-1'), 'acked');
    await settle();
    expect(sink.messages).toHaveLength(1);
    expect(received[0]?.envelopeTo).toEqual(['invitee@example.org']);
    expect(received[0]?.parsed.from?.value[0]?.address).toBe('trial-t-own@demo.example');
    expect(received[0]?.parsed.subject).toBe('Invitation');

    // The untrusted trial's stranger is refused: nothing else reaches the sink,
    // and the spool is told it failed.
    await until(
      () => untrustedShim.outcomeRequests.flat().some((r) => r.id === 'untrusted-1'),
      'the refusal reported to the untrusted spool'
    );
    expect(sink.messages.map((m) => m.envelopeTo[0])).toEqual(['invitee@example.org']);
    expect(
      untrustedShim.outcomeRequests.flat().find((r) => r.id === 'untrusted-1')
    ).toMatchObject({ outcome: 'failed' });
    expect(logLines.join('\n')).toContain('untrusted-trial');
  });
});
