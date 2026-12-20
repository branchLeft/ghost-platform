import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { HostEntryPoint, HostPorts, StepRequest } from '../../src/executePorts.js';
import { ImportRefusal, type PromotionRecord } from '../../src/promotionImport.js';
import {
  promotionHostPorts,
  type AttemptEvent,
  type DemoDrainClient,
  type DemoExportReply,
  type PromotionDeps,
} from '../../src/promotionHosts.js';
import { PermanentStepError } from '../../src/errors.js';

const KEY = `age1${'q'.repeat(58)}`;
const BUNDLE = new TextEncoder().encode('ENCRYPTED-BUNDLE-BYTES');
const SHA = createHash('sha256').update(BUNDLE).digest('hex');
const RECORD: PromotionRecord = {
  request_id: 'promo-1',
  tenant_id: 't-1',
  demo_id: 'demo-uuid-1',
  state: 'approved',
  approval: { approval_id: 'ap-1', approved_at: '2026-12-20T09:00:00Z' },
  consent: { id: 'cr-1', recorded_at: '2026-12-20T08:00:00Z', wording_version: 'v3' },
};
const NOW = new Date('2026-12-20T10:00:00Z');
const GOOD_BUNDLE: DemoExportReply = {
  code: 0,
  stdout: '',
  stderr: '',
  bundle: { length: BUNDLE.byteLength, sha256: SHA, bytes: BUNDLE },
};

interface Overrides {
  keyReply?: string;
  demo?: DemoExportReply;
  statusReply?: string;
  /** Step keys recorded complete, for record-promoted. */
  completed?: string[];
  /** Whether a drain client is passed at all. */
  drainClient?: boolean;
  drainFails?: boolean;
  undrainFails?: boolean;
}

function fakes(overrides: Overrides = {}) {
  const events: AttemptEvent[] = [];
  const sent: string[] = [];
  const docs: string[] = [];
  const spool = new Map<string, Uint8Array>();
  const failed: Array<[string, string]> = [];
  const promoted: string[] = [];
  const drained: string[] = [];
  const completed = new Set(overrides.completed ?? []);
  const drain: DemoDrainClient = {
    drain: async (slot, demo, promotion) => {
      if (overrides.drainFails) throw new Error('BROKER_DOWN_PLACEHOLDER');
      drained.push(`drain ${slot} ${demo} ${promotion}`);
    },
    undrain: async (slot, demo, promotion) => {
      if (overrides.undrainFails) throw new Error('BROKER_DOWN_PLACEHOLDER');
      drained.push(`undrain ${slot} ${demo} ${promotion}`);
    },
  };
  const ledgerHadExportAtSend: boolean[] = [];
  let counter = 0;
  const deps: PromotionDeps = {
    source: {
      record: async (id) => (id === 'promo-1' ? RECORD : undefined),
      demoSlotOf: async () => 'demo-3',
      demoOriginOf: async () => 'https://demo3.example',
    },
    ledger: {
      append: async (e) => {
        events.push(e);
      },
      latestKeyed: async (promotionId) => {
        const keyed = events.filter((e) => e.promotionId === promotionId && e.recipient !== undefined);
        const last = keyed[keyed.length - 1];
        return last === undefined ? undefined : { attemptId: last.attemptId, recipient: last.recipient ?? '' };
      },
      exportSent: async (attemptId) =>
        events.some((e) => e.attemptId === attemptId && e.step === 'export-demo'),
    },
    spool: {
      put: async (id, bytes) => {
        spool.set(id, bytes);
      },
      take: async (id) => spool.get(id),
      drop: async (id) => {
        spool.delete(id);
      },
    },
    marks: {
      markFailed: async (promotionId, step) => {
        failed.push([promotionId, step]);
      },
      markPromoted: async (promotionId) => {
        promoted.push(promotionId);
      },
    },
    steps: { isComplete: async (key) => completed.has(key) },
    ...(overrides.drainClient === false ? {} : { drain }),
    tenant: {
      send: async (verb, slug) => {
        sent.push(`${verb} ${slug}`);
        if (verb === 'import-key') {
          return {
            code: 0,
            stdout: overrides.keyReply ?? `slug=${slug}\npromotion=promo-1\npublic=${KEY}\n`,
            stderr: '',
          };
        }
        return { code: 0, stdout: overrides.statusReply ?? 'slug=t1\npromotion=promo-1\nstate=passed\n', stderr: '' };
      },
      stream: async () => ({ code: 0, stdout: 'counts posts=1 pages=0 members=0\nuploads 0\n', stderr: '' }),
    },
    demo: {
      exportApproved: async (_slot, _attempt, document) => {
        sent.push('export-approved');
        docs.push(document);
        ledgerHadExportAtSend.push(events.some((e) => e.step === 'export-demo'));
        return overrides.demo ?? GOOD_BUNDLE;
      },
    },
    colourOf: async () => 'a',
    now: () => NOW,
    newAttemptId: () => `123e4567-e89b-42d3-a456-42661417400${counter++}`,
  };
  return { deps, events, sent, docs, spool, failed, promoted, drained, ledgerHadExportAtSend };
}

function ports(deps?: PromotionDeps): { host: HostPorts; calls: string[] } {
  const calls: string[] = [];
  const plain: HostEntryPoint = {
    run: async (r) => {
      calls.push(`fallback ${r.id}`);
    },
  };
  const base = {
    'app-host': plain,
    'demo-host': plain,
    controller: plain,
    edge: plain,
    'db-host': plain,
    'storage-gateway': plain,
    dns: plain,
  } as unknown as HostPorts;
  return { host: promotionHostPorts(base, deps), calls };
}

const req = (id: StepRequest['id'], inputs: Record<string, string>): StepRequest => ({
  key: `t/${id}`,
  id,
  idempotencyKey: `t/${id}@x`,
  inputs,
});
const P = { slot: 't1', promotion_id: 'promo-1' };
const run = (host: HostPorts, r: StepRequest): Promise<void> => (host['app-host'] as HostEntryPoint).run(r);

describe('promotion steps', () => {
  it('switched off by default: every promotion step refuses by name', async () => {
    const { host } = ports();
    await expect(run(host, req('import-key', P))).rejects.toThrow(/switched off/);
    await expect(run(host, req('confirm-import-status', { slot: 't1' }))).rejects.toThrow(/switched off/);
  });

  it('a direct sign-up asks no host a promotion step, so a stray one is refused before any send', async () => {
    const f = fakes({ statusReply: 'record=none\n' });
    await expect(run(ports(f.deps).host, req('confirm-import-status', { slot: 't1' }))).rejects.toThrow(
      /not-a-promotion/
    );
    expect(f.sent).toEqual([]);
  });

  it('publication goes on only on passed; awaiting stops and marks the promotion failed', async () => {
    const f = fakes({ statusReply: 'slug=t1\npromotion=promo-1\nstate=awaiting\n' });
    await expect(run(ports(f.deps).host, req('confirm-import-status', P))).rejects.toThrow(/import-awaiting/);
    expect(f.failed).toEqual([['promo-1', 'confirm-import-status']]);
  });

  it('a swapped key is refused and names the step', async () => {
    const f = fakes({ keyReply: `slug=other\npromotion=promo-1\npublic=${KEY}\n` });
    await expect(run(ports(f.deps).host, req('import-key', P))).rejects.toThrow(/key-slug-mismatch/);
    expect(f.failed).toEqual([['promo-1', 'import-key']]);
  });

  it('the approval document comes from the record and the attempt only, never the request', async () => {
    const f = fakes();
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await run(host, req('export-demo', { ...P, demo_id: 'evil', demo_slug: 'demo-9' }));
    const doc = JSON.parse(f.docs[0] ?? '{}') as Record<string, string>;
    expect(doc['demo_id']).toBe('demo-uuid-1');
    expect(doc['demo_slug']).toBe('demo-3');
    expect(doc['promotion_id']).toBe('promo-1');
    expect(doc['consent_record_id']).toBe('cr-1');
    expect(doc['recipient']).toBe(KEY);
  });

  it('an attempt is recorded before each send, and a retry makes a new attempt', async () => {
    const f = fakes();
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await run(host, req('export-demo', P));
    expect(f.ledgerHadExportAtSend).toEqual([true]);
    // An attempt is used once: a second export on it is refused.
    await expect(run(host, req('export-demo', P))).rejects.toThrow(/attempt-used/);
    // A retry is a new key under a new attempt.
    await run(host, req('import-key', P));
    expect(new Set(f.events.map((e) => e.attemptId)).size).toBe(2);
  });

  it('no bundle byte is written to a record, and the spool copy goes after the import', async () => {
    const f = fakes();
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await run(host, req('export-demo', P));
    await run(host, req('import-promotion', P));
    expect(f.spool.size).toBe(0);
    const recorded = JSON.stringify(f.events);
    expect(recorded).not.toContain('ENCRYPTED-BUNDLE');
    expect(recorded).toContain(KEY);
  });

  it('refuses a bundle whose checksum does not match, and keeps nothing', async () => {
    const f = fakes({ demo: { ...GOOD_BUNDLE, bundle: { length: BUNDLE.byteLength, sha256: '0'.repeat(64), bytes: BUNDLE } } });
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await expect(run(host, req('export-demo', P))).rejects.toThrow(/bundle-sha256/);
    expect(f.spool.size).toBe(0);
  });

  it('a demo host that hands back no bundle refuses by name', async () => {
    const f = fakes({ demo: { code: 0, stdout: '', stderr: '' } });
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await expect(run(host, req('export-demo', P))).rejects.toThrow(/bundle-not-received/);
  });

  it('a demo host that refuses the verb is a permanent refusal with its reason', async () => {
    const f = fakes({ demo: { code: 2, stdout: '', stderr: 'branchleft-export-entry: refused reason=not-enabled\n' } });
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await expect(run(host, req('export-demo', P))).rejects.toThrow(/not-enabled/);
  });

  it('drain-demo refuses not-built by name until a drain client is passed', async () => {
    const f = fakes({ drainClient: false });
    const { host } = ports(f.deps);
    await expect(run(host, req('drain-demo', P))).rejects.toThrow(/not-built/);
    expect(f.drained).toEqual([]);
  });

  it('drain-demo drains the demo for its slot, demo and promotion, and nothing else', async () => {
    const f = fakes();
    const { host } = ports(f.deps);
    await run(host, req('drain-demo', P));
    expect(f.drained).toEqual(['drain t1 demo-uuid-1 promo-1']);
  });

  it('record-promoted marks PROMOTED only when the import, the first dump and the publish are recorded', async () => {
    const f = fakes({ completed: ['t-1/confirm-import-status', 't-1/enrol-backups'] });
    const { host } = ports(f.deps);
    await expect(run(host, req('record-promoted', P))).rejects.toThrow(/step-not-recorded \(publish-hostnames\)/);
    expect(f.promoted).toEqual([]);
    expect(f.failed).toEqual([['promo-1', 'record-promoted']]);
  });

  it('record-promoted refuses when the first dump is missing', async () => {
    const f = fakes({ completed: ['t-1/confirm-import-status', 't-1/publish-hostnames'] });
    const { host } = ports(f.deps);
    await expect(run(host, req('record-promoted', P))).rejects.toThrow(/enrol-backups/);
    expect(f.promoted).toEqual([]);
  });

  it('record-promoted marks the promotion once all three are recorded', async () => {
    const f = fakes({
      completed: ['t-1/confirm-import-status', 't-1/enrol-backups', 't-1/publish-hostnames'],
    });
    const { host } = ports(f.deps);
    await run(host, req('record-promoted', P));
    expect(f.promoted).toEqual(['promo-1']);
  });

  it('a permanent refusal before PROMOTED undrains the demo, after marking it failed', async () => {
    const f = fakes({ statusReply: 'slug=t1\npromotion=promo-1\nstate=failed\n' });
    const { host } = ports(f.deps);
    await expect(run(host, req('confirm-import-status', P))).rejects.toThrow(/import-not-passed/);
    expect(f.failed).toEqual([['promo-1', 'confirm-import-status']]);
    expect(f.drained).toEqual(['undrain t1 demo-uuid-1 promo-1']);
  });

  it('a failed undrain is named and the demo is not left looking undrained', async () => {
    const f = fakes({ statusReply: 'slug=t1\npromotion=promo-1\nstate=failed\n', undrainFails: true });
    const { host } = ports(f.deps);
    const failure = run(host, req('confirm-import-status', P));
    await expect(failure).rejects.toThrow(PermanentStepError);
    await expect(run(host, req('confirm-import-status', P))).rejects.toThrow(/may still be drained/);
  });

  it('a transient failure is retried by the executor and does not undrain', async () => {
    const f = fakes({ demo: { code: 4, stdout: '', stderr: '' } });
    const { host } = ports(f.deps);
    await run(host, req('import-key', P));
    await expect(run(host, req('export-demo', P))).rejects.toThrow(/busy/);
    expect(f.drained).toEqual([]);
    expect(f.failed).toEqual([]);
  });

  it('a step outside the promotion goes to the entry point it had', async () => {
    const f = fakes();
    const { host, calls } = ports(f.deps);
    await run(host, req('first-deploy', { slot: 't1' }));
    expect(calls).toEqual(['fallback first-deploy']);
  });

  it('an ImportRefusal carries only its reason and field names', () => {
    expect(new ImportRefusal('key-slug-mismatch').message).toBe('promotion import refused: key-slug-mismatch');
  });
});
