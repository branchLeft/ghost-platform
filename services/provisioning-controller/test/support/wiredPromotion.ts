import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostPorts } from '../../src/index.js';
import { openPromotion, type PromotionRequests } from '../../src/promotionWiring.js';
import { promotionHostPorts, settleAll, type PromotionDeps } from '../../src/promotionHosts.js';
import type { PromotionConfig } from '../../src/promotionConfig.js';
import {
  DEMO_HOSTNAME,
  DEMO_ID,
  DRAIN_SLOT,
  EXPORT_SLOT,
  NOW,
  PROMO,
  PromotionWorld,
  RECORD,
  TENANT_ID,
} from './promotionWorld.js';

export function configIn(root: string): PromotionConfig {
  const bindingsFile = join(root, 'bindings.json');
  writeFileSync(
    bindingsFile,
    JSON.stringify({
      bindings: [{ demoId: DEMO_ID, exportSlot: EXPORT_SLOT, drainSlot: DRAIN_SLOT }],
    }),
    { mode: 0o600 }
  );
  const brokerKeyFile = join(root, 'broker.key');
  writeFileSync(brokerKeyFile, randomBytes(32), { mode: 0o600 });
  return {
    promotionDir: join(root, 'promo'),
    brokerUrl: 'http://127.0.0.1:9',
    brokerKeyFile,
    bindingsFile,
    demoSsh: {
      keyFile: '/etc/c/demo_key',
      knownHostsFile: '/etc/c/known',
      jumpHops: [],
      target: { user: 'export', host: 'demo.example.test' },
    },
  };
}

/** The broker as the world has it, answering over the routes of ghost-platform#1535. */
export function brokerFetch(world: PromotionWorld): typeof globalThis.fetch {
  return (async (url: string, init: NonNullable<Parameters<typeof globalThis.fetch>[1]>) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(Buffer.from(init.body as Buffer).toString('utf8')) as {
      slot: string;
      hostname: string;
      promotionId: string;
    };
    const send = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
    if (path === '/demo-drain') {
      const word = await world.brokerDrain(body.slot, body.hostname, body.promotionId);
      if (word === 'unanswered') throw new Error('no answer');
      if (word === 'drained') return send(200, { slot: body.slot, drained: true });
      if (word === 'unconfirmed') return send(503, { drained: false });
      if (word === 'locked') return send(409, { reason: 'locked' });
      if (word === 'mismatch') return send(409, { reason: 'wrong-demo' });
      return send(409, { reason: 'drained-otherwise' });
    }
    const word = await world.brokerUndrain(body.slot, body.hostname, body.promotionId);
    if (word === 'unanswered') throw new Error('no answer');
    if (word === 'released') return send(200, { slot: body.slot, released: true });
    if (word === 'not-held') return send(200, { slot: body.slot, released: false });
    if (word === 'locked') return send(409, { reason: 'locked' });
    if (word === 'mismatch') return send(409, { reason: 'wrong-demo' });
    return send(409, { reason: 'drained-by-other' });
  }) as unknown as typeof globalThis.fetch;
}

export function requestsOf(world: PromotionWorld): PromotionRequests {
  return {
    record: () => RECORD,
    approvedFor: (tenantId) => (tenantId === TENANT_ID ? PROMO : undefined),
    demoAddress: () => DEMO_HOSTNAME,
    markPromoted: () =>
      world.markPromotedReply === 'promoted' ? world.recordPromoted() : world.markPromotedReply,
    isPromoted: () => world.promoted,
    markFailed: (_id, step, reason) => {
      world.failedMarks.push([PROMO, `${step}:${reason}`]);
      if (world.countFileWrites) world.fileWrite('mark-failed');
      return 'failed';
    },
  };
}

/** One run through the real wiring: broker client, file ledger, file spool, bindings, guard; stand-in hosts. */
export function wiredPorts(
  world: PromotionWorld,
  config: PromotionConfig,
  over: Partial<PromotionRequests> = {},
  at: Date = NOW,
  unavailableLimit?: number
) {
  return world.portsWith((entries, state) => {
    const opened = openPromotion(
      config,
      {
        tenant: { send: world.tenantSend },
        transfer: { pipe: world.pipe },
        demo: { exportApproved: world.demoExport as never, discardBundle: world.discardBundle },
        colourOf: async () => 'a',
        unitStateOf: world.unitStateOf,
      },
      {
        state,
        requests: { ...requestsOf(world), ...over },
        fetch: brokerFetch(world),
        now: () => at,
        ...(unavailableLimit !== undefined && { unavailableLimit }),
        sleep: async (ms: number) => void world.waits.push(ms),
        alert: async (message: string) => void world.alerts.push(message),
        newAttemptId: () =>
          `00000000-0000-4000-8000-${String(world.attemptsUsed.size + 1).padStart(12, '0')}`,
      }
    );
    // What is still owed is settled before the first read of the register, as `runCli` does before it plans.
    let settled = false;
    const guarded = opened.guard({ read: async () => world.entry });
    // With file writes counted, each write of the ledger and of the marks is a place the run can be killed
    // (after it is made), so a sweep can kill the run at write n for every n.
    const deps: PromotionDeps = world.countFileWrites
      ? {
          ...opened.deps,
          ledger: {
            ...opened.deps.ledger,
            history: (id) => opened.deps.ledger.history(id),
            append: async (event) => {
              await opened.deps.ledger.append(event);
              world.fileWrite(`ledger:${event.step}`);
            },
          },
        }
      : opened.deps;
    return {
      hosts: promotionHostPorts(entries as unknown as HostPorts, deps),
      register: {
        read: async (tenantId: string) => {
          if (!settled) {
            settled = true;
            await settleAll(deps);
          }
          return guarded.read(tenantId);
        },
      },
    };
  });
}
