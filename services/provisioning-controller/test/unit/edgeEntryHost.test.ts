import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EdgeEntryHost,
  FileEdgeHostnames,
  PermanentStepError,
  executeDeparture,
  executeOnboarding,
  type AppHostClaims,
  type EdgeEntryTransport,
  type EdgeVerb,
  type EntryClaim,
  type EntryReply,
  type HostEntryPoint,
  type PublishedHostnames,
  type RecordedApproval,
  type RegisterEntry,
  type StepId,
  type StepRequest,
} from '../../src/index.js';
import { World } from '../support/doubles.js';

const ZONE = 'sites.example.test';
const APP_HOST_IP = '10.0.1.5';

/** Two tenants on one app host: each has a slot, a name under the platform zone and a claim. */
const A = { slot: 'tenant-a', hostname: `alpha.${ZONE}`, claim: claim(40000) };
const B = { slot: 'tenant-b', hostname: `beta.${ZONE}`, claim: claim(40010) };

function claim(portA: number): EntryClaim {
  return { uid: 30000 + (portA % 100), portA, portB: portA + 1, portHealth: portA + 2 };
}

const reply = (code: number, stderr = ''): EntryReply => ({ code, stdout: '', stderr });

/** What the plan's own register carries: its port is a plan input the host never agreed to. */
const PLAN_PORT = 8101;

const request = (id: StepId, slot: string, hostnames: readonly string[]): StepRequest => ({
  key: `${slot}/${id}`,
  id,
  idempotencyKey: `${slot}/${id}@digest`,
  inputs: { hostnames, port: PLAN_PORT, slot },
});
const publish = (t: { slot: string; hostname: string }): StepRequest =>
  request('publish-hostnames', t.slot, [t.hostname]);
const withdraw = (t: { slot: string; hostname: string }): StepRequest =>
  request('withdraw-hostnames', t.slot, [t.hostname]);

interface Sent {
  readonly verb: EdgeVerb;
  readonly slug: string;
  readonly payload: Readonly<Record<string, unknown>> | undefined;
}

type Descriptor = Readonly<Record<string, unknown>>;

/**
 * The edge program's own rules for a published descriptor, as `branchleft-edge-entry` has them
 * (`claim_of`, `served_hostname`, `backend_of` and `read_descriptor` in
 * hetzner/edge-t/entry/branchleft_edge_entry.py, branchLeft/shared-infra pull request 1473 at
 * 999b8b60): the body is at most 65536 bytes of one JSON object, `slug` is the slug it is published
 * under, `kind` is tenant, `hostname` is one `ours` label (or a `theirs` name outside the owned
 * domains), `siteUrl` is exactly https:// and the served name, `appHostIp` is RFC 1918 and
 * `ports.a` is a whole number from 1024 to 65535. Returns the refusal's words, or undefined when
 * the program would accept the bytes.
 */
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const RFC1918 = [/^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./];
function edgeRefusal(slug: string, body: string): string | undefined {
  if (Buffer.byteLength(body) > 65536) return 'descriptor on stdin exceeds 65536 bytes';
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 'descriptor on stdin is not valid JSON';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return 'descriptor on stdin must be a JSON object';
  }
  const d = parsed as Record<string, unknown>;
  if (d['slug'] !== slug) return 'descriptor slug does not match the slug it is published under';
  if (d['kind'] !== 'tenant') return 'only a paying tenant is published (kind must be tenant)';
  const spec = d['hostname'] as { kind?: unknown; sub?: unknown } | null | undefined;
  if (typeof spec !== 'object' || spec === null) return 'hostname must be an object';
  if (spec.kind !== 'ours') return 'hostname.kind must be ours';
  if (typeof spec.sub !== 'string' || !LABEL.test(spec.sub))
    return 'hostname.sub is not a plain label';
  const served = `${spec.sub}.${ZONE}`;
  if (d['siteUrl'] !== `https://${served}` && d['siteUrl'] !== `https://${served}/`) {
    return 'siteUrl must be exactly https:// and the served hostname';
  }
  const ip = d['appHostIp'];
  if (typeof ip !== 'string' || !RFC1918.some((r) => r.test(ip)) || ip.split('.').length !== 4) {
    return 'appHostIp must be a private IPv4 address';
  }
  const port = (d['ports'] as { a?: unknown } | undefined)?.a;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    return 'ports.a must be a whole number from 1024 to 65535';
  }
  return undefined;
}

/**
 * A stand-in for the edge's program as it is on shared-infra main: `publish SLUG` keeps the JSON
 * object it was given under the slug, `withdraw SLUG` removes the slug's file (and is not
 * troubled by one that is not there), and a slug or body it dislikes is `refused:` with exit 1.
 * With `strict` it also refuses a name or a backend another tenant's file already holds, as the
 * edge's own change does; main does not, so by default it takes anything.
 */
class FakeEdge implements EdgeEntryTransport {
  readonly sent: Sent[] = [];
  /** The descriptor directory: the files by slug. */
  readonly files = new Map<string, Descriptor>();
  strict = false;
  /** Replies to give, in order, instead of acting. */
  readonly forced: EntryReply[] = [];

  async send(
    verb: EdgeVerb,
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply> {
    this.sent.push({ verb, slug, payload });
    const next = this.forced.shift();
    if (next !== undefined) return next;
    if (!/^[a-z0-9-]{1,63}$/.test(slug)) return reply(1, `refused: invalid slug: '${slug}'\n`);
    if (verb === 'withdraw') {
      this.files.delete(slug);
      return reply(0);
    }
    if (payload === undefined) return reply(1, 'refused: descriptor on stdin is not valid JSON\n');
    const refusal = edgeRefusal(slug, JSON.stringify(payload));
    if (refusal !== undefined) return reply(1, `refused: ${refusal}\n`);
    if (this.strict) {
      for (const [other, file] of this.files) {
        if (
          other !== slug &&
          (nameOf(file) === nameOf(payload) || backendOf(file) === backendOf(payload))
        ) {
          return reply(1, 'refused: hostname or backend is held by another tenant\n');
        }
      }
    }
    this.files.set(slug, payload);
    return reply(0);
  }
}

const nameOf = (d: Descriptor): string => String((d['hostname'] as { sub: string }).sub);
const backendOf = (d: Descriptor): string =>
  `${String(d['appHostIp'])}:${String((d['ports'] as { a: number }).a)}`;

/** The app host's claims, read when asked; a test changes one to show the step reads it then. */
class FakeClaims implements AppHostClaims {
  readonly asked: string[] = [];
  readonly claims = new Map<string, EntryClaim | null>([
    [A.slot, A.claim],
    [B.slot, B.claim],
  ]);

  async claimOf(slug: string): Promise<EntryClaim | null> {
    this.asked.push(slug);
    return this.claims.get(slug) ?? null;
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pc-edge-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Rig {
  readonly host: EdgeEntryHost;
  readonly edge: FakeEdge;
  readonly claims: FakeClaims;
  readonly ledger: PublishedHostnames;
  readonly fallback: StepRequest[];
}

function rig(): Rig {
  const edge = new FakeEdge();
  const claims = new FakeClaims();
  const ledger = new FileEdgeHostnames(join(dir, 'edge-hostnames'));
  const fallback: StepRequest[] = [];
  const next: HostEntryPoint = {
    run: async (r) => {
      fallback.push(r);
    },
  };
  const host = new EdgeEntryHost({
    transport: edge,
    claims,
    hostnames: ledger,
    appHostIp: APP_HOST_IP,
    platformZone: ZONE,
    fallback: next,
  });
  return { host, edge, claims, ledger, fallback };
}

const descriptorOf = (t: { slot: string; hostname: string; claim: EntryClaim }): Descriptor => ({
  version: 1,
  kind: 'tenant',
  slug: t.slot,
  siteUrl: `https://${t.hostname}`,
  appHostIp: APP_HOST_IP,
  ports: { a: t.claim.portA, b: t.claim.portB, health: t.claim.portHealth },
  live: 'a',
  hostname: { kind: 'ours', sub: t.hostname.split('.')[0], gated: false },
});

describe('publish-hostnames', () => {
  it('sends the tenant descriptor under its slot with the host claim and the app host address', async () => {
    const { host, edge } = rig();
    await host.run(publish(A));
    expect(edge.sent).toEqual([{ verb: 'publish', slug: A.slot, payload: descriptorOf(A) }]);
    expect(edge.files.get(A.slot)).toEqual(descriptorOf(A));
  });

  it('takes the port from the host claim read when the step runs, never from the plan', async () => {
    const { host, edge, claims } = rig();
    await host.run(publish(A));
    expect((edge.sent[0]?.payload?.['ports'] as { a: number }).a).toBe(A.claim.portA);
    expect(claims.asked).toEqual([A.slot]);
    // The host's claim moves between two runs: the second descriptor carries the new number.
    claims.claims.set(A.slot, claim(40050));
    await host.run(publish(A));
    expect(claims.asked).toEqual([A.slot, A.slot]);
    expect((edge.files.get(A.slot)?.['ports'] as { a: number }).a).toBe(40050);
    for (const sent of edge.sent) {
      expect(JSON.stringify(sent.payload)).not.toContain(String(PLAN_PORT));
    }
  });

  it('run again, it changes nothing: one descriptor, the same bytes, one record', async () => {
    const { host, edge, ledger } = rig();
    await host.run(publish(A));
    const first = JSON.stringify(edge.files.get(A.slot));
    await host.run(publish(A));
    await host.run(publish(A));
    expect([...edge.files.keys()]).toEqual([A.slot]);
    expect(JSON.stringify(edge.files.get(A.slot))).toBe(first);
    expect(await ledger.heldBy(A.slot)).toEqual([A.hostname]);
    expect(await readdir(join(dir, 'edge-hostnames'))).toEqual([A.hostname]);
  });

  it('refuses a hostname already published for another tenant, and sends the edge nothing', async () => {
    const { host, edge, ledger } = rig();
    await host.run(publish(A));
    const sentBefore = edge.sent.length;
    const stolen = { ...B, hostname: A.hostname };
    await expect(host.run(publish(stolen))).rejects.toBeInstanceOf(PermanentStepError);
    await expect(host.run(publish(stolen))).rejects.toThrow(/already published for another tenant/);
    expect(edge.sent).toHaveLength(sentBefore);
    expect([...edge.files.keys()]).toEqual([A.slot]);
    expect(await ledger.heldBy(B.slot)).toEqual([]);
    expect(await ledger.heldBy(A.slot)).toEqual([A.hostname]);
  });

  it('keeps a hostname that the edge refused for another tenant from being held here', async () => {
    const { host, edge, ledger } = rig();
    edge.strict = true;
    // The edge's own record says tenant A holds the name; this controller's record was lost.
    edge.files.set(A.slot, descriptorOf(A));
    const stolen = { ...B, hostname: A.hostname, claim: claim(40010) };
    await expect(host.run(publish(stolen))).rejects.toBeInstanceOf(PermanentStepError);
    await expect(host.run(publish(stolen))).rejects.toThrow(/held by another tenant/);
    expect(await ledger.heldBy(B.slot)).toEqual([]);
    expect([...edge.files.keys()]).toEqual([A.slot]);
  });

  it('lets a name that was withdrawn be published for another tenant', async () => {
    const { host, edge } = rig();
    await host.run(publish(A));
    await host.run(withdraw(A));
    await host.run(publish({ ...B, hostname: A.hostname }));
    expect(nameOf(edge.files.get(B.slot) ?? {})).toBe('alpha');
    expect(edge.files.has(A.slot)).toBe(false);
  });

  it('holds only the name it is publishing when a tenant changes its name', async () => {
    const { host, ledger } = rig();
    await host.run(publish(A));
    const renamed = { ...A, hostname: `gamma.${ZONE}` };
    await host.run(publish(renamed));
    expect(await ledger.heldBy(A.slot)).toEqual([renamed.hostname]);
    // The old name is free for the next tenant.
    await host.run(publish({ ...B, hostname: A.hostname }));
    expect(await ledger.heldBy(B.slot)).toEqual([A.hostname]);
  });

  it('refuses before it sends: no claim, a port the edge would not take, or a name it cannot publish', async () => {
    const { host, edge, claims } = rig();
    claims.claims.set('tenant-c', null);
    await expect(host.run(publish({ slot: 'tenant-c', hostname: `c.${ZONE}` }))).rejects.toThrow(
      /no claim/
    );
    claims.claims.set('tenant-d', claim(80));
    await expect(host.run(publish({ slot: 'tenant-d', hostname: `d.${ZONE}` }))).rejects.toThrow(
      /port/
    );
    const refusals: [StepRequest, RegExp][] = [
      [request('publish-hostnames', A.slot, []), /one name/],
      [request('publish-hostnames', A.slot, [A.hostname, B.hostname]), /one name/],
      [request('publish-hostnames', A.slot, ['www.customer.example']), /platform zone/],
      [request('publish-hostnames', A.slot, [ZONE]), /platform zone/],
      [request('publish-hostnames', A.slot, [`a.b.${ZONE}`]), /platform zone/],
      [request('publish-hostnames', A.slot, [`Alpha.${ZONE}`]), /platform zone/],
      [request('publish-hostnames', 'Tenant_A', [A.hostname]), /slot/],
      [{ ...publish(A), inputs: { hostnames: [A.hostname] } }, /slot/],
      [{ ...publish(A), inputs: { hostnames: 'alpha', slot: A.slot } }, /one name/],
    ];
    for (const [bad, message] of refusals) {
      const outcome = host.run(bad);
      await expect(outcome).rejects.toBeInstanceOf(PermanentStepError);
      await expect(outcome).rejects.toThrow(message);
    }
    expect(edge.sent).toEqual([]);
  });
});

describe('the bytes sent are the shape the edge program accepts', () => {
  it('passes the edge program rules for each tenant, and the old plan inputs would not', async () => {
    const { host, edge } = rig();
    await host.run(publish(A));
    await host.run(publish(B));
    for (const sent of edge.sent) {
      expect(edgeRefusal(sent.slug, JSON.stringify(sent.payload))).toBeUndefined();
    }
    // The register's own inputs (names, port, slot) are not a descriptor: the program refuses them.
    const planInputs = JSON.stringify({ hostnames: [A.hostname], port: PLAN_PORT, slot: A.slot });
    expect(edgeRefusal(A.slot, planInputs)).toMatch(/slug does not match/);
  });

  it('sends no key the edge does not read and none that carries the owner or a secret', async () => {
    const { host, edge } = rig();
    await host.run(publish(A));
    const keys = Object.keys(edge.sent[0]?.payload ?? {}).sort();
    expect(keys).toEqual([
      'appHostIp',
      'hostname',
      'kind',
      'live',
      'ports',
      'siteUrl',
      'slug',
      'version',
    ]);
    expect(JSON.stringify(edge.sent[0]?.payload)).not.toMatch(/mail|owner|secret|password|token/i);
  });
});

describe('withdraw-hostnames', () => {
  it('withdraws exactly one tenant and leaves every other tenant published', async () => {
    const { host, edge, ledger } = rig();
    await host.run(publish(A));
    await host.run(publish(B));
    edge.sent.length = 0;
    await host.run(withdraw(A));
    expect(edge.sent).toEqual([{ verb: 'withdraw', slug: A.slot, payload: undefined }]);
    expect([...edge.files.keys()]).toEqual([B.slot]);
    expect(await ledger.heldBy(A.slot)).toEqual([]);
    expect(await ledger.heldBy(B.slot)).toEqual([B.hostname]);
  });

  it('never releases a name another tenant holds, even one the departing tenant lists', async () => {
    const { host, ledger } = rig();
    await host.run(publish(A));
    await host.run(withdraw({ slot: B.slot, hostname: A.hostname }));
    expect(await ledger.heldBy(A.slot)).toEqual([A.hostname]);
  });

  it('is not troubled by a tenant that was never published, and changes nothing when repeated', async () => {
    const { host, edge, ledger } = rig();
    await host.run(publish(B));
    await host.run(withdraw(A));
    await host.run(withdraw(A));
    expect([...edge.files.keys()]).toEqual([B.slot]);
    expect(await ledger.heldBy(B.slot)).toEqual([B.hostname]);
  });

  it('keeps the record when the edge did not confirm the withdraw', async () => {
    const { host, edge, ledger } = rig();
    await host.run(publish(A));
    edge.forced.push(reply(3, 'failed: zone configuration is missing or unreadable\n'));
    await expect(host.run(withdraw(A))).rejects.toThrow(/did not complete/);
    expect(await ledger.heldBy(A.slot)).toEqual([A.hostname]);
  });

  it('needs a slot the edge would accept and sends nothing without one', async () => {
    const { host, edge } = rig();
    const bad = host.run({ ...withdraw(A), inputs: { hostnames: [A.hostname] } });
    await expect(bad).rejects.toBeInstanceOf(PermanentStepError);
    expect(edge.sent).toEqual([]);
  });
});

describe('the edge answer is checked, not assumed', () => {
  const cases: [string, EntryReply, 'permanent' | 'retry'][] = [
    [
      'a refusal by the program',
      reply(1, 'refused: hostname.sub is not a plain label\n'),
      'permanent',
    ],
    ['a usage error', reply(2, 'usage: branchleft-edge-entry publish SLUG\n'), 'permanent'],
    [
      'a failure on the host, as main reports it',
      reply(1, 'failed: No space left on device\n'),
      'retry',
    ],
    ['a failure on the host, as the edge change reports it', reply(3, 'failed: zone x\n'), 'retry'],
    ['a status it does not know', reply(7, ''), 'retry'],
    ['a refusal with no words', reply(1, ''), 'retry'],
    ['a shell that could not start the program', reply(127, 'sudo: not found\n'), 'retry'],
  ];

  for (const verb of ['publish', 'withdraw'] as const) {
    for (const [name, answer, outcome] of cases) {
      it(`${verb}: ${name} is ${outcome === 'permanent' ? 'a stop' : 'a retry'}, never done`, async () => {
        const { host, edge } = rig();
        edge.forced.push(answer);
        const run = host.run(verb === 'publish' ? publish(A) : withdraw(A));
        await expect(run).rejects.toThrow();
        const error = (await run.catch((e: unknown) => e)) as Error;
        edge.forced.push(answer);
        const again = (await host
          .run(verb === 'publish' ? publish(A) : withdraw(A))
          .catch((e: unknown) => e)) as Error;
        expect(error).toBeInstanceOf(Error);
        expect(again instanceof PermanentStepError).toBe(outcome === 'permanent');
      });
    }
  }

  it('carries only the program words, with no control character and no more than a line', async () => {
    const { host, edge } = rig();
    edge.forced.push(reply(1, `refused: ${'x'.repeat(400)}\u001b[31m\nsecond line\n`));
    const error = (await host.run(publish(A)).catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/^the edge entry refused publish: x+/);
    expect(error.message.length).toBeLessThan(260);
    expect(error.message).not.toMatch(/\p{Cc}/u);
    expect(error.message).not.toContain('second line');
  });

  it('lets a transport failure through to the retry policy and keeps the name held for the retry', async () => {
    const { host, edge, ledger } = rig();
    const original = edge.send.bind(edge);
    edge.send = async () => {
      throw new Error('The host entry point did not answer within 120000 ms.');
    };
    await expect(host.run(publish(A))).rejects.toThrow(/did not answer/);
    expect(await ledger.heldBy(A.slot)).toEqual([A.hostname]);
    edge.send = original;
    await host.run(publish(A));
    expect(edge.files.has(A.slot)).toBe(true);
  });

  it('does not count a publish that the edge refused as held by the tenant', async () => {
    const { host, edge, ledger } = rig();
    edge.forced.push(
      reply(1, 'refused: siteUrl must be exactly https:// and the served hostname\n')
    );
    await expect(host.run(publish(A))).rejects.toBeInstanceOf(PermanentStepError);
    expect(await ledger.heldBy(A.slot)).toEqual([]);
  });
});

describe('the other steps of the edge entry point', () => {
  it('passes every step it does not serve to the configured program and sends the edge nothing', async () => {
    const { host, edge, fallback } = rig();
    const purge = request('purge-media-cache', A.slot, []);
    await host.run(purge);
    expect(fallback).toEqual([purge]);
    expect(edge.sent).toEqual([]);
  });
});

describe('the plan: the adapter serves the steps the plan gives it', () => {
  const ENTRY: RegisterEntry = {
    tenantId: 'tenant-id-a',
    mediaFolder: 'media-folder-a',
    stateFolder: 'STATE_FOLDER_PLACEHOLDER',
    mediaBucket: 'bucket-a',
    appHostSlot: A.slot,
    legacyPlacement: { port: PLAN_PORT, uid: 30001 },
    hostnames: [A.hostname],
    mediaMode: 's3',
  };
  const onboarding: RecordedApproval = {
    approvalId: 'APPROVAL_ONBOARD',
    tenantId: ENTRY.tenantId,
    approvedAt: '2026-01-01T00:00:00Z',
    scopes: ['setup', 'web-address', 'first-deploy'],
  };
  const departure: RecordedApproval = {
    approvalId: 'APPROVAL_DEPART',
    tenantId: ENTRY.tenantId,
    approvedAt: '2026-01-02T00:00:00Z',
    scopes: ['departure'],
  };

  it('publishes on the onboarding run with the host claim, and withdraws on the departure run', async () => {
    const { host, edge } = rig();
    const world = new World();
    world.entry = ENTRY;
    world.approval = onboarding;
    const ports = world.ports();
    const withEdge = { ...ports, hosts: { ...ports.hosts, edge: host } };
    const result = await executeOnboarding(onboarding.approvalId, withEdge);
    expect(result.status).toBe('complete');
    expect(result.ran).toContain(`${ENTRY.tenantId}/publish-hostnames`);
    expect(edge.files.get(A.slot)).toEqual(descriptorOf(A));

    world.approval = departure;
    // The 30-day hold after the final export has passed by the time the edge is reached.
    world.afterEvent = (event) => {
      if (event.type === 'step-complete' && event.key?.endsWith('/take-final-export')) {
        world.nowAt = new Date(Date.parse(event.at) + 31 * 24 * 60 * 60 * 1000).toISOString();
      }
    };
    const gone = await executeDeparture(departure.approvalId, withEdge);
    expect(gone.status).toBe('complete');
    expect(gone.ran).toContain(`${ENTRY.tenantId}/withdraw-hostnames`);
    expect(edge.files.size).toBe(0);
  });

  it('stops the run at the step when the edge refuses it, and the step is not recorded complete', async () => {
    const { host, edge } = rig();
    const world = new World();
    world.entry = ENTRY;
    world.approval = onboarding;
    edge.forced.push(reply(1, 'refused: hostname or backend is held by another tenant\n'));
    const ports = world.ports();
    const result = await executeOnboarding(onboarding.approvalId, {
      ...ports,
      hosts: { ...ports.hosts, edge: host },
    });
    expect(result.status).toBe('stopped');
    expect(result.stoppedAt?.key).toBe(`${ENTRY.tenantId}/publish-hostnames`);
    expect(world.state.completeKeys()).not.toContain(`${ENTRY.tenantId}/publish-hostnames`);
  });
});
