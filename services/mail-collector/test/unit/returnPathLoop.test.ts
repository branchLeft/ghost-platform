import { randomBytes } from 'node:crypto';
import type { Transporter } from 'nodemailer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { createDeliveryClient } from '../../src/deliveryClient.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { decodeOutcomeMessageId } from '../../src/outcomeId.js';
import { parseOutcomeReturnPaths } from '../../src/outcomeReturnPaths.js';
import { createLogger } from '../../src/log.js';
import { createFailureCounter } from '../../src/submissionFailures.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import {
  DRAIN_TOKEN,
  NEWSLETTER,
  QUOTA_FREE,
  countingThrottle,
  until,
} from '../helpers/loopHarness.js';

const KEY = randomBytes(32).toString('hex');
const SHARED_PARENT = 'sites.example';
const SITE_A = `alpha.${SHARED_PARENT}`;
const SITE_B = `beta.${SHARED_PARENT}`;
const OWN = 'own-site.example';
const UNLISTED = 'unlisted.example';

// Two sites on one host share the parent's row; one site on its own domain has
// its own row; an unlisted domain has none.
const PATHS = parseOutcomeReturnPaths(
  [`${SHARED_PARENT}=outcomes@${SHARED_PARENT}`, `${OWN}=outcomes@${OWN}`].join(',')
);

interface Sent {
  envelope?: { from: string; to: string | string[] };
  messageId?: string;
  dsn?: unknown;
  from: string;
  to: string;
}

const withDomain = (id: string, domain: string, from: string): QueuedMessage => ({
  ...NEWSLETTER(id),
  domain,
  from,
  to: `reader-${id}@example.com`,
});

describe('the return path, through the real collector loop', () => {
  let shimShared: FakeShimServer;
  let shimOwn: FakeShimServer;
  let urlShared: string;
  let urlOwn: string;
  let stop: (() => Promise<void>) | undefined;
  let sent: Sent[];

  beforeEach(async () => {
    shimShared = new FakeShimServer(DRAIN_TOKEN);
    shimOwn = new FakeShimServer(DRAIN_TOKEN);
    urlShared = await shimShared.listen();
    urlOwn = await shimOwn.listen();
    shimShared.outcomesEnabled = true;
    shimOwn.outcomesEnabled = true;
    sent = [];
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    await shimShared.close();
    await shimOwn.close();
  });

  function start(targets: DrainTarget[]) {
    // The real delivery client; only the SMTP transport is a recorder.
    const transporter = {
      sendMail: async (options: Sent) => {
        sent.push(options);
        return {};
      },
      close() {},
    } as unknown as Transporter;
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: 1,
      secure: false,
      user: 'collector',
      pass: 'unused',
      outcomes: { returnPaths: PATHS!, messageIdKey: KEY },
      transporterFactory: () => transporter,
    });
    const runtime = createCollectorRuntime({
      store: createFakeTargetStore(targets),
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 }),
      deliveryClient,
      sweegoQuota: QUOTA_FREE,
      sweegoFailures: createFailureCounter(),
      enforceHeaderFrom: true,
      throttle: countingThrottle(),
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    stop = () => runtime.stop();
  }

  const sentFor = (id: string): Sent => {
    const found = sent.find((s) => decodeOutcomeMessageId(s.messageId ?? '')?.id === id);
    const plain = sent.find((s) => s.to === `reader-${id}@example.com`);
    return (found ?? plain)!;
  };

  it('two sites on one host: each message returns to the shared parent row, notices requested, message id signed', async () => {
    shimShared.enqueue(withDomain('a-1', SITE_A, `hello@${SITE_A}`));
    shimShared.enqueue(withDomain('b-1', SITE_B, `hello@${SITE_B}`));
    start([{ id: 'shared-host', baseUrl: urlShared, route: 'mx1', sitesParent: SHARED_PARENT }]);
    await until(() => sent.length === 2, 'two submissions');
    for (const id of ['a-1', 'b-1']) {
      const s = sentFor(id);
      expect(s.envelope?.from).toBe(`outcomes@${SHARED_PARENT}`);
      expect(s.dsn).toBeDefined();
      expect(decodeOutcomeMessageId(s.messageId ?? '')).toMatchObject({
        targetId: 'shared-host',
        id,
      });
    }
  });

  it('one site on its own domain: returns to its own row', async () => {
    shimOwn.enqueue(withDomain('own-1', OWN, `hello@${OWN}`));
    start([{ id: 'own-host', baseUrl: urlOwn, route: 'mx1', sendingDomain: OWN }]);
    await until(() => sent.length === 1, 'one submission');
    const s = sentFor('own-1');
    expect(s.envelope?.from).toBe(`outcomes@${OWN}`);
    expect(decodeOutcomeMessageId(s.messageId ?? '')).toMatchObject({
      targetId: 'own-host',
      id: 'own-1',
    });
  });

  it('a domain with no row is submitted with no envelope of ours, no notice request and no signed id', async () => {
    shimOwn.enqueue(withDomain('plain-1', UNLISTED, `hello@${UNLISTED}`));
    start([{ id: 'plain-host', baseUrl: urlOwn, route: 'mx1', sendingDomain: UNLISTED }]);
    await until(() => sent.length === 1, 'one submission');
    const s = sentFor('plain-1');
    expect(s.envelope).toBeUndefined();
    expect(s.dsn).toBeUndefined();
    expect(s.messageId).toBeUndefined();
  });
});
