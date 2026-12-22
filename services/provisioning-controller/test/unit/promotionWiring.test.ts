import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENTRY_EXIT,
  EXIT,
  TenantEntryHost,
  runCli,
  type EntryReply,
  type EntryTransport,
  type EntryVerb,
  type HostEntryPoint,
  type StepRequest,
} from '../../src/index.js';
import { sshPromotionTransports, type PromotionRequests } from '../../src/promotionWiring.js';
import { promotionMarks } from '../../src/promotionStores.js';
import { ProvisioningStore } from '../../src/service/store.js';
import { CONSENT } from './consentRecord.js';
import { APPROVAL } from '../support/doubles.js';
import { DEMO_HOSTNAME, DRAIN_SLOT, PROMO, PromotionWorld } from '../support/promotionWorld.js';
import { Workdir } from '../support/workdir.js';
import { configIn, wiredPorts } from '../support/wiredPromotion.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pc-wired-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Passes until one completes: the release is sent on one pass and the unit is confirmed on a later one. */
async function untilDone(world: PromotionWorld, config: ReturnType<typeof configIn>) {
  let result = await world.runWith(wiredPorts(world, config));
  for (let i = 1; i < 4 && (result === 'died' || result.status !== 'complete'); i += 1) {
    result = await world.runWith(wiredPorts(world, config));
  }
  return result;
}

describe('a whole move through the real wiring, with stand-in hosts that keep state', () => {
  it('goes from an approved request to PROMOTED, once, with the demo and the site never both open', async () => {
    const world = new PromotionWorld();
    const config = configIn(dir);
    expect(await untilDone(world, config)).toMatchObject({ status: 'complete' });
    expect(world.promoted).toBe(true);
    expect(world.published).toBe(true);
    expect(world.importsRun).toBe(1);
    expect(world.invariants()).toEqual([]);
    // The real parts were used: the broker was asked over its routes with the demo's slot and hostname, and the ledger is a file.
    expect(world.calls('drain ')[0]).toBe(`drain ${DRAIN_SLOT} ${DEMO_HOSTNAME} ${PROMO}`);
    expect(existsSync(join(config.promotionDir, `ledger-${PROMO}.jsonl`))).toBe(true);
    // Run again: finished is finished, nothing is asked of any host.
    const before = world.log.length;
    expect(await world.runWith(wiredPorts(world, config))).toMatchObject({ status: 'complete' });
    expect(world.log.slice(before).filter((l) => !l.startsWith('write:'))).toEqual([]);
  });

  it('with a death in the middle, a second run carries on from the files and ends PROMOTED, or stops with the demo open', async () => {
    // Where the demo is closed, found on a run with no death.
    const probe = new PromotionWorld();
    await untilDone(probe, configIn(mkdtempSync(join(tmpdir(), 'pc-probe-'))));
    const closedAt =
      probe.log.filter((l) => l.startsWith('write:')).indexOf('write:demo-drained') + 1;
    const total = probe.writes;
    expect(closedAt).toBeGreaterThan(0);
    for (let at = 1; at <= total; at += 1) {
      const root = mkdtempSync(join(tmpdir(), 'pc-death-'));
      try {
        const world = new PromotionWorld();
        const config = configIn(root);
        world.deathAt = at;
        // The death is one-shot (the write count only rises): `dead` is cleared between passes, and the move goes on.
        let died = false;
        for (let pass = 0; pass < 4; pass += 1) {
          if ((await world.runWith(wiredPorts(world, config))) === 'died') died = true;
          world.dead = false;
        }
        expect(died, `death at write ${String(at)}`).toBe(true);
        expect(world.invariants(), `death after write ${String(at)}`).toEqual([]);
        expect(world.promoted || world.demoOpen, `death after write ${String(at)}`).toBe(true);
        if (at === closedAt) {
          // Died with the demo closed and the broker's answer not yet written: it carries on to the end.
          expect(world.promoted).toBe(true);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

/** A stand-in tenant host that keeps its claim and refuses `await-import` once a stack is in place. */
class Host implements EntryTransport {
  readonly sent: Array<{ verb: EntryVerb; payload: unknown }> = [];
  claimed = false;
  secrets = false;
  stack = false;
  async send(
    verb: EntryVerb,
    _slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply> {
    this.sent.push({ verb, payload });
    const ok = (stdout = ''): EntryReply => ({ code: 0, stdout, stderr: '' });
    if (verb === 'status') {
      return ok(
        this.claimed
          ? `claimed-here=yes\nuid=30000\nport_a=40000\nport_b=40001\nport_health=40002\nvolumes=yes\nsecrets=${this.secrets ? 'yes' : 'no'}\nstack=${this.stack ? 'yes' : 'no'}\nenabled=no\nslot=no\n`
          : 'claimed-here=no\n'
      );
    }
    if (verb === 'claim') {
      this.claimed = true;
      return ok('claimed uid=30000 port_a=40000 port_b=40001 port_health=40002\n');
    }
    if (verb === 'secrets') {
      this.secrets = true;
      return ok('written\n');
    }
    if (verb === 'await-import') {
      if (this.stack)
        return { code: ENTRY_EXIT.refused, stdout: '', stderr: 'refused: stack-exists\n' };
      return ok('awaiting\n');
    }
    if (verb === 'stack') {
      this.stack = true;
      return ok('compose.yml written\n');
    }
    return ok();
  }
}

const fallback: HostEntryPoint = { run: async () => undefined };
const inputs = {
  secrets: async () => ({ template: 'A=\n', values: { A: 'x' } }),
  stack: async () => ({
    size: 'standard' as const,
    mail: true,
    environment: { url: 'https://site.example.test', mail__transport: 'SMTP' },
  }),
  deployKey: async () => 'k',
  owner: async () => ({
    colour: 'a' as const,
    name: 'n',
    siteUrl: 'https://site.example.test',
    siteTitle: 't',
  }),
};
const step = (id: StepRequest['id'], extra: Record<string, unknown>): StepRequest => ({
  key: `t/${id}`,
  id,
  idempotencyKey: `t/${id}@d`,
  inputs: { slot: 'site-a', ...extra },
});

describe('await-import is sent before the stack, for a promotion only', () => {
  it('a promotion’s site gets it after the claim and secrets and before the stack', async () => {
    const host = new Host();
    const adapter = new TenantEntryHost({ transport: host, inputs, fallback });
    await adapter.run(step('render-host-secrets', {}));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    expect(host.sent.map((s) => s.verb).filter((v) => v !== 'status')).toEqual([
      'claim',
      'secrets',
      'await-import',
      'stack',
    ]);
    expect(host.sent.find((s) => s.verb === 'await-import')?.payload).toEqual({ promotion: PROMO });
  });

  it('a direct sign-up sends exactly what it always sent', async () => {
    const host = new Host();
    const adapter = new TenantEntryHost({ transport: host, inputs, fallback });
    await adapter.run(step('render-host-secrets', {}));
    await adapter.run(step('render-compose-file', {}));
    expect(host.sent.map((s) => s.verb).filter((v) => v !== 'status')).toEqual([
      'claim',
      'secrets',
      'stack',
    ]);
  });
});

describe('the switch', () => {
  let work: Workdir;
  beforeEach(async () => {
    work = await Workdir.create();
  });
  afterEach(async () => {
    await work.remove();
  });

  const run = async (config: string) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['--config', config, '--approval-id', APPROVAL.approvalId], {
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
      env: { PATH: process.env['PATH'] },
    });
    return { code, stdout, stderr };
  };
  const plan = async (config: string) => {
    const stdout: string[] = [];
    const code = await runCli(['--config', config, '--plan'], {
      stdout: (l) => stdout.push(l),
      stderr: () => undefined,
      env: { PATH: process.env['PATH'] },
    });
    return { code, stdout };
  };

  it('off: the start-up, the plan and the host requests of a direct sign-up are the same with the section absent, off, or off with its other settings left unset', async () => {
    const results: Array<{ plan: string[]; calls: string[]; code: number }> = [];
    for (const section of [
      undefined,
      { enabled: false },
      { enabled: false, promotionDir: 'not-absolute' },
    ]) {
      const w = await Workdir.create();
      try {
        const config = await w.deployment(section === undefined ? {} : { promotion: section });
        const planned = await plan(config);
        const ran = await (async () => {
          const stdout: string[] = [];
          const code = await runCli(['--config', config, '--approval-id', APPROVAL.approvalId], {
            stdout: (l) => stdout.push(l),
            stderr: () => undefined,
            env: { PATH: process.env['PATH'] },
          });
          return code;
        })();
        const calls = (await w.calledIds()).slice();
        results.push({ plan: planned.stdout, calls, code: ran });
      } finally {
        await w.remove();
      }
    }
    expect(results[0]?.code).toBe(EXIT.complete);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect(results[0]?.calls).not.toContain('check-promotion');
  });

  it('on: every missing setting is named, and the controller does not start', async () => {
    for (const key of ['promotionDir', 'brokerUrl', 'brokerKeyFile', 'bindingsFile', 'demoSsh']) {
      const w = await Workdir.create();
      try {
        const section: Record<string, unknown> = { ...configIn(w.dir), enabled: true };
        delete section[key];
        const out = await (async () => {
          const config = await w.deployment({ promotion: section });
          const stderr: string[] = [];
          const code = await runCli(['--config', config, '--approval-id', APPROVAL.approvalId], {
            stdout: () => undefined,
            stderr: (l) => stderr.push(l),
            env: { PATH: process.env['PATH'] },
          });
          return { code, stderr: stderr.join('\n') };
        })();
        expect(out.code, key).toBe(EXIT.usage);
        expect(out.stderr, key).toContain(`promotion.${key}`);
        expect(await w.calledIds()).toEqual([]);
      } finally {
        await w.remove();
      }
    }
  });

  it('on with every setting but no tenant or demo transport from the deployment: refuses, and runs nothing', async () => {
    const config = await work.deployment({ promotion: { ...configIn(work.dir), enabled: true } });
    const out = await run(config);
    expect(out.code).toBe(EXIT.usage);
    expect(out.stderr.join('\n')).toContain('promotion');
    expect(await work.calledIds()).toEqual([]);
  });
});

describe('1. a direct sign-up approved through the store runs as on main, with the switch on', () => {
  it('a request that names a demo with no hostname refuses by name, and is never taken for a direct sign-up', async () => {
    const world = new PromotionWorld();
    world.entry = { ...world.entry, promotionId: undefined };
    const ports = wiredPorts(world, configIn(dir), { demoAddress: () => undefined });
    await expect(world.runWith(ports)).rejects.toThrow(/promotion-id-not-set/);
    expect(world.calls('drain ')).toEqual([]);
    expect(world.calls('export-approved')).toEqual([]);
    expect(world.published).toBe(false);
  });

  it('a request that names no demo is not a move: no guard refusal, no broker, no demo host, no import', async () => {
    const world = new PromotionWorld();
    world.entry = { ...world.entry, promotionId: undefined };
    const ports = wiredPorts(world, configIn(dir), { approvedFor: () => undefined });
    expect(await world.runWith(ports)).toMatchObject({ status: 'complete' });
    expect(world.calls('drain ')).toEqual([]);
    expect(world.calls('export-approved')).toEqual([]);
    expect(world.calls('tenant ')).toEqual([]);
    expect(world.published).toBe(true);
  });
});

/** The store as the promotion's requests, for a test: the deployment's route stands here. */
const storeAsRequests = (store: ProvisioningStore): PromotionRequests => ({
  record: () => undefined,
  approvedFor: () => undefined,
  demoAddress: () => undefined,
  markPromoted: (id) => store.markPromoted(id).kind,
  isPromoted: (id) => store.isPromoted(id),
  markFailed: (id, step, reason) => store.markFailed(id, step, reason).kind,
});

describe('the failed mark goes to the store, and a promoted request is never marked failed', () => {
  const TENANT_UUID = '11111111-1111-4111-8111-111111111111';
  function approved(): { store: ProvisioningStore; id: string } {
    const store = new ProvisioningStore({ newId: () => crypto.randomUUID() });
    store.seedDemoTenant(TENANT_UUID, 'LIVE');
    const made = store.createRequest(TENANT_UUID, 'essentials', CONSENT);
    if (made.kind !== 'recorded') throw new Error('not recorded');
    store.approve(made.request.request_id, 'signup@example.test');
    return { store, id: made.request.request_id };
  }

  it('a failed promotion is `failed` in the store with its step and reason', async () => {
    const { store, id } = approved();
    const marks = promotionMarks(storeAsRequests(store));
    await marks.markFailed(id, 'export-demo', 'demo-gone');
    expect(store.getRequest(id)).toMatchObject({
      state: 'failed',
      approval: null,
      failure: { step: 'export-demo', reason: 'demo-gone' },
    });
  });

  it('a promoted request stays promoted and approved when a late failure is marked', async () => {
    const { store, id } = approved();
    const marks = promotionMarks(storeAsRequests(store));
    expect(await marks.markPromoted(id)).toBe('promoted');
    await marks.markFailed(id, 'export-demo', 'demo-gone');
    expect(store.getRequest(id)).toMatchObject({ state: 'approved', failure: null });
    expect(store.isPromoted(id)).toBe(true);
  });

  it('through a real run, the step that stopped and a short word reach the mark', async () => {
    const world = new PromotionWorld();
    world.garbleStatusAfterImport = 'always';
    await world.runWith(wiredPorts(world, configIn(dir)));
    expect(world.failedMarks).toHaveLength(1);
    expect(world.failedMarks[0]?.[1]).toMatch(/^[a-z-]+:[a-z-]+$/);
  });
});

describe('the unit state the release reads: status for its slug, the unit’s own word, read fresh', () => {
  /** A fake ssh program: it records its words, then prints the status lines and the `unit=` line in `unit.txt`. */
  function statusProgram(): string {
    const program = join(dir, 'ssh');
    writeFileSync(
      program,
      [
        '#!/bin/sh',
        `printf "%s\\n" "$@" > "${dir}/argv"`,
        "printf 'claimed-here=yes\\nuid=30000\\nport_a=40000\\nport_b=40001\\nport_health=40002\\nvolumes=yes\\nsecrets=yes\\nstack=yes\\nenabled=yes\\nslot=no\\n'",
        `cat "${dir}/unit.txt"`,
        '',
      ].join('\n')
    );
    chmodSync(program, 0o755);
    return program;
  }
  const unitTxt = (line: string): void => writeFileSync(join(dir, 'unit.txt'), `${line}\n`);
  const lastWordsSent = (): string[] =>
    readFileSync(join(dir, 'argv'), 'utf8').trim().split('\n').slice(-2);

  it('sends status for the slug and returns the unit’s word, reading it again on every call', async () => {
    const transports = sshPromotionTransports(
      {
        keyFile: '/etc/controller/entry_key',
        knownHostsFile: '/etc/controller/known_hosts',
        jumpHops: [],
        target: { user: 'entry', host: 'host.example.test' },
        sshProgram: statusProgram(),
        timeoutMs: 5000,
      },
      configIn(dir),
      { PATH: process.env['PATH'] ?? '', HOME: dir }
    );
    unitTxt('unit=activating');
    expect(await transports.unitStateOf('site-a')).toBe('activating');
    expect(lastWordsSent()).toEqual(['status', 'site-a']);
    unitTxt('unit=active');
    expect(await transports.unitStateOf('site-a')).toBe('active');
  });

  it('returns null for a host that prints no unit line', async () => {
    const transports = sshPromotionTransports(
      {
        keyFile: '/etc/controller/entry_key',
        knownHostsFile: '/etc/controller/known_hosts',
        jumpHops: [],
        target: { user: 'entry', host: 'host.example.test' },
        sshProgram: statusProgram(),
        timeoutMs: 5000,
      },
      configIn(dir),
      { PATH: process.env['PATH'] ?? '', HOME: dir }
    );
    writeFileSync(join(dir, 'unit.txt'), '');
    expect(await transports.unitStateOf('site-a')).toBeNull();
  });
});
