import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermanentStepError } from '../../src/errors.js';
import { orderSteps } from '../../src/order.js';
import { PROMOTION_ONLY_STEP_IDS, buildSteps, type StepId } from '../../src/plan.js';
import type { RegisterEntry } from '../../src/ports.js';
import { SSH_ENTRY_VERBS } from '../../src/sshEntryTransport.js';
import { stackFromRow, type StackFacts } from '../../src/stackFromRow.js';
import {
  ENTRY_EXIT,
  ENTRY_VERBS,
  TenantEntryHost,
  type EntryClaim,
  type EntryClock,
  type EntryReply,
  type EntryTransport,
  type EntryVerb,
  type OwnerParameters,
  type StackParameters,
  type TenantEntryInputs,
} from '../../src/tenantEntryHost.js';
import type { StepRequest } from '../../src/executePorts.js';
import { PromotionWorld } from '../support/promotionWorld.js';
import { configIn, wiredPorts } from '../support/wiredPromotion.js';

// A promoted site's mail is held on `stub` through its import and released by `restack` before it
// publishes. Each part below is one link of that chain.

const PROMO = 'promo-1';
const SLOT = 'demo-tenant';

/** A mail-on register row, as the register holds it, with the facts the controller does not hold. */
const ROW: RegisterEntry = {
  tenantId: 'tenant-1',
  mediaFolder: 'demo-tenant',
  stateFolder: 'state-folder-1',
  mediaBucket: 'branchleft-media-demo-tenant',
  appHostSlot: SLOT,
  hostnames: ['demo-tenant.sites.publicpress.co.uk'],
  mail: true,
  backups: true,
  mediaMode: 's3',
};
const FACTS: StackFacts = {
  size: 'standard',
  siteUrl: 'https://demo-tenant.sites.publicpress.co.uk',
  databaseHost: '10.20.1.200',
  databasePort: 3306,
  databaseName: 'ghost_demo_tenant',
  databaseUser: 'ghost_demo_tenant',
  s3Region: 'hel1',
  s3Endpoint: 'https://hel1.your-objectstorage.com',
  mailFrom: 'hello@demo-tenant.sites.publicpress.co.uk',
};

const built = stackFromRow(ROW, FACTS);
if (!built.ok) throw new Error('the test row must build a stack');
const PARAMS: StackParameters = built.entry;

const CLAIM: EntryClaim = { uid: 30000, portA: 40000, portB: 40001, portHealth: 40002 };
const OWNER: OwnerParameters = {
  colour: 'a',
  name: 'Owner',
  siteUrl: FACTS.siteUrl ?? '',
  siteTitle: 'Site',
};

interface Sent {
  readonly verb: EntryVerb;
  readonly payload: Readonly<Record<string, unknown>> | undefined;
}

type Env = Readonly<Record<string, unknown>>;

/**
 * A tenant host that keeps the states the adapter reads (claimed, secrets, stack, enabled) and
 * records every verb it is sent. `refuse` names a verb that the host refuses, by its word.
 */
class Host implements EntryTransport {
  readonly sent: Sent[] = [];
  claimed = false;
  secrets = false;
  stack: Env | undefined;
  enabled = false;
  refuse: Partial<Record<EntryVerb, string>> = {};
  /** The unit's state on every status read, once `unitSequence` is used up; null omits the line (an older host). */
  unit: string | null = 'active';
  /** Unit states answered to the next status reads, in order, before `unit` applies. */
  readonly unitSequence: string[] = [];
  /** The text `restack` answers with. */
  restackReply = 'compose.yml replaced\n';

  /** The verbs sent, without status reads. */
  get verbs(): EntryVerb[] {
    return this.sent.map((s) => s.verb).filter((v) => v !== 'status');
  }

  payloadOf(verb: EntryVerb): Env | undefined {
    return this.sent.find((s) => s.verb === verb)?.payload as Env | undefined;
  }

  async send(
    verb: EntryVerb,
    _slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply> {
    this.sent.push({ verb, payload });
    const ok = (stdout = ''): EntryReply => ({ code: ENTRY_EXIT.done, stdout, stderr: '' });
    if (verb === 'status') {
      const yn = (b: boolean): string => (b ? 'yes' : 'no');
      const unit = this.unitSequence.shift() ?? this.unit;
      return ok(
        [
          `claimed-here=${yn(this.claimed)}`,
          `uid=${CLAIM.uid}`,
          `port_a=${CLAIM.portA}`,
          `port_b=${CLAIM.portB}`,
          `port_health=${CLAIM.portHealth}`,
          'volumes=yes',
          `secrets=${yn(this.secrets)}`,
          `stack=${yn(this.stack !== undefined)}`,
          `enabled=${yn(this.enabled)}`,
          'slot=no',
          ...(unit === null ? [] : [`unit=${unit}`]),
        ].join('\n') + '\n'
      );
    }
    const word = this.refuse[verb];
    if (word !== undefined) {
      return { code: ENTRY_EXIT.refused, stdout: '', stderr: `refused: ${word}\n` };
    }
    if (verb === 'claim') {
      this.claimed = true;
      return ok('claimed\n');
    }
    if (verb === 'secrets') {
      this.secrets = true;
      return ok('written\n');
    }
    if (verb === 'await-import') return ok('awaiting\n');
    if (verb === 'stack') {
      this.stack = payload as Env;
      return ok('compose.yml written\n');
    }
    if (verb === 'enable') {
      this.enabled = true;
      return ok('enabled\n');
    }
    if (verb === 'restack') {
      this.stack = payload as Env;
      return ok(this.restackReply);
    }
    return ok();
  }
}

/** The provider the adapter asks: the stack parameters are read through `params`, so a test may change them. */
function providerFor(holder: { params: StackParameters }): TenantEntryInputs {
  return {
    secrets: async () => ({ template: 'A=\n', values: { A: 'x' } }),
    stack: async () => holder.params,
    deployKey: async () => 'ssh-ed25519 AAAA',
    owner: async () => OWNER,
  };
}

/** A clock that only moves when it is slept on: a test never waits for real, and can read how long was asked. */
function fakeClock(): EntryClock & { waits: number[] } {
  let at = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => at,
    sleep: async (ms: number) => {
      waits.push(ms);
      at += ms;
    },
  };
}

const adapterFor = (
  host: Host,
  holder: { params: StackParameters },
  clock: EntryClock = fakeClock()
): TenantEntryHost =>
  new TenantEntryHost({
    transport: host,
    inputs: providerFor(holder),
    fallback: { run: async () => undefined },
    clock,
  });

const step = (id: StepId, extra: Record<string, string> = {}): StepRequest => ({
  key: `t/${id}`,
  id,
  idempotencyKey: `t/${id}@d`,
  inputs: { slot: SLOT, ...extra },
});

/** The stack a host is sent for a site, promoted or not. */
async function stackSentFor(promoted: boolean): Promise<Env> {
  const host = new Host();
  const holder = { params: PARAMS };
  const adapter = adapterFor(host, holder);
  await adapter.run(step('render-host-secrets'));
  await adapter.run(step('render-compose-file', promoted ? { promotion_id: PROMO } : {}));
  const sent = host.payloadOf('stack');
  if (sent === undefined) throw new Error('no stack was sent');
  return sent;
}

describe('the held stack: stub while the import runs, the provider’s own transport otherwise', () => {
  it('a promotion’s stack holds mail on stub, and every other field equals a direct sign-up’s for the same row', async () => {
    const held = await stackSentFor(true);
    const direct = await stackSentFor(false);
    const heldEnv = held['environment'] as Record<string, unknown>;
    const directEnv = direct['environment'] as Record<string, unknown>;
    expect(heldEnv['mail__transport']).toBe('stub');
    expect(directEnv['mail__transport']).toBe('SMTP');
    expect({ ...heldEnv, mail__transport: 'SMTP' }).toEqual(directEnv);
    expect(held['size']).toBe(direct['size']);
    expect(held['mail']).toBe(direct['mail']);
  });

  it('a direct sign-up sends exactly the provider’s three fields, unchanged', async () => {
    const direct = await stackSentFor(false);
    expect(direct).toEqual({
      size: PARAMS.size,
      mail: PARAMS.mail,
      environment: PARAMS.environment,
    });
  });

  it('a promotion sends await-import before the stack, as it always did', async () => {
    const host = new Host();
    const adapter = adapterFor(host, { params: PARAMS });
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    expect(host.verbs).toEqual(['claim', 'secrets', 'await-import', 'stack']);
    expect(host.payloadOf('await-import')).toEqual({ promotion: PROMO });
  });

  it('a promotion whose provider transport is not SMTP is refused before any change to the host, naming the setting', async () => {
    for (const transport of ['sendmail', undefined]) {
      const environment: Record<string, unknown> = { ...PARAMS.environment };
      if (transport === undefined) delete environment['mail__transport'];
      else environment['mail__transport'] = transport;
      const host = new Host();
      const adapter = adapterFor(host, {
        params: { ...PARAMS, environment: environment as StackParameters['environment'] },
      });
      await adapter.run(step('render-host-secrets'));
      const attempt = adapter.run(step('render-compose-file', { promotion_id: PROMO }));
      await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
      await expect(attempt).rejects.toThrow(/mail__transport/);
      expect(host.verbs).toEqual(['claim', 'secrets']);
    }
  });

  it('a direct sign-up with a provider transport that is not SMTP is sent unchanged, as before', async () => {
    const host = new Host();
    const environment = { ...PARAMS.environment, mail__transport: 'sendmail' };
    const adapter = adapterFor(host, {
      params: { ...PARAMS, environment: environment as StackParameters['environment'] },
    });
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file'));
    expect(host.payloadOf('stack')?.['environment']).toEqual(environment);
  });
});

describe('release-mail: restack with the provider’s own transport, and nothing else', () => {
  it('sends restack with exactly the three fields, and its environment differs from the held stack in mail__transport only', async () => {
    const host = new Host();
    const holder = { params: PARAMS };
    const adapter = adapterFor(host, holder);
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    host.enabled = true;
    await adapter.run(step('release-mail', { promotion_id: PROMO }));

    const held = host.payloadOf('stack') as Env;
    const released = host.payloadOf('restack') as Env;
    expect(Object.keys(released).sort()).toEqual(['environment', 'mail', 'size']);
    expect(released['size']).toBe(held['size']);
    expect(released['mail']).toBe(held['mail']);
    const { mail__transport: heldTransport, ...heldRest } = held['environment'] as Env;
    const { mail__transport: releasedTransport, ...releasedRest } = released['environment'] as Env;
    expect(heldTransport).toBe('stub');
    expect(releasedTransport).toBe('SMTP');
    expect(releasedRest).toEqual(heldRest);
    expect(host.verbs).toEqual(['claim', 'secrets', 'await-import', 'stack', 'restack']);
  });

  it('is refused, with nothing sent, unless the unit is enabled with its secrets and stack', async () => {
    const host = new Host();
    const adapter = adapterFor(host, { params: PARAMS });
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    await expect(adapter.run(step('release-mail', { promotion_id: PROMO }))).rejects.toBeInstanceOf(
      PermanentStepError
    );
    expect(host.verbs).not.toContain('restack');
  });

  it('is refused, with nothing sent, for a request with no promotion id', async () => {
    const host = new Host();
    const adapter = adapterFor(host, { params: PARAMS });
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    host.enabled = true;
    await expect(adapter.run(step('release-mail'))).rejects.toBeInstanceOf(PermanentStepError);
    expect(host.verbs).not.toContain('restack');
  });

  it('is refused, with nothing sent, when the provider’s transport is not SMTP or the mail is off', async () => {
    const cases: StackParameters[] = [
      { ...PARAMS, environment: { ...PARAMS.environment, mail__transport: 'stub' } },
      { ...PARAMS, mail: false },
    ];
    for (const params of cases) {
      const host = new Host();
      const holder = { params: PARAMS };
      const adapter = adapterFor(host, holder);
      await adapter.run(step('render-host-secrets'));
      await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
      host.enabled = true;
      holder.params = params;
      await expect(
        adapter.run(step('release-mail', { promotion_id: PROMO }))
      ).rejects.toBeInstanceOf(PermanentStepError);
      expect(host.verbs).not.toContain('restack');
    }
  });

  it('a host refusal of the restack is a permanent refusal, named by its word', async () => {
    const host = new Host();
    host.refuse.restack = 'frozen-setting';
    const adapter = adapterFor(host, { params: PARAMS });
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    host.enabled = true;
    const attempt = adapter.run(step('release-mail', { promotion_id: PROMO }));
    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/frozen-setting/);
  });

  it('restack is a verb the adapter and the SSH transport both accept', () => {
    expect(ENTRY_VERBS).toContain('restack');
    expect(SSH_ENTRY_VERBS).toContain('restack');
  });
});

describe('release-mail waits until the restarted unit is active, and sends restack once', () => {
  /** A promoted site, enabled, its stack in place; the unit states are then set for the release's own reads. */
  async function readyToRelease(host: Host, clock: ReturnType<typeof fakeClock>) {
    const adapter = adapterFor(host, { params: PARAMS }, clock);
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    host.enabled = true;
    return adapter;
  }
  const releaseStep = (): StepRequest => step('release-mail', { promotion_id: PROMO });
  const restacks = (host: Host): number => host.verbs.filter((v) => v === 'restack').length;

  it('waits one interval, reads until the unit is active, and sends restack once', async () => {
    const host = new Host();
    const clock = fakeClock();
    const adapter = await readyToRelease(host, clock);
    // The first read is the release's own check before the restart; then the restart is still starting, then active.
    host.unitSequence.push('active', 'activating', 'active');
    await adapter.run(releaseStep());
    expect(clock.waits).toEqual([30_000, 30_000]);
    expect(restacks(host)).toBe(1);
  });

  it('a failed unit throws a plain error, which is tried again, and no second restack is sent in the same run', async () => {
    const host = new Host();
    const clock = fakeClock();
    const adapter = await readyToRelease(host, clock);
    host.unitSequence.push('active', 'failed');
    const attempt = adapter.run(releaseStep());
    await expect(attempt).rejects.toThrow(/failed/);
    await expect(attempt).rejects.not.toBeInstanceOf(PermanentStepError);
    expect(restacks(host)).toBe(1);
  });

  it('a unit that is never active throws at the time limit, reading once per interval', async () => {
    const host = new Host();
    const clock = fakeClock();
    const adapter = await readyToRelease(host, clock);
    host.unitSequence.push('active');
    host.unit = 'activating';
    const attempt = adapter.run(releaseStep());
    await expect(attempt).rejects.toThrow(/limit/);
    await expect(attempt).rejects.not.toBeInstanceOf(PermanentStepError);
    expect(clock.waits.every((ms) => ms === 30_000)).toBe(true);
    const total = clock.waits.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(3_600_000);
    expect(total).toBeLessThan(3_600_000 + 2 * 30_000);
    expect(restacks(host)).toBe(1);
  });

  it('an older host that prints no unit line is refused before anything is sent, and nothing is waited for', async () => {
    const host = new Host();
    const clock = fakeClock();
    const adapter = await readyToRelease(host, clock);
    host.unit = null;
    const attempt = adapter.run(releaseStep());
    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/unit state/);
    expect(restacks(host)).toBe(0);
    expect(clock.waits).toEqual([]);
  });

  it('a restack that says the unit is not running is refused without a wait', async () => {
    const host = new Host();
    const clock = fakeClock();
    const adapter = await readyToRelease(host, clock);
    host.restackReply =
      'compose.yml replaced\nnot restarted: not running, the file is read at its next start\n';
    const attempt = adapter.run(releaseStep());
    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/not running/);
    expect(clock.waits).toEqual([]);
  });

  it('a promotion with mail off is not held: its stack is a direct sign-up’s, on the provider’s own transport', async () => {
    const run = async (promoted: boolean): Promise<Env> => {
      const host = new Host();
      const adapter = adapterFor(host, { params: { ...PARAMS, mail: false } });
      await adapter.run(step('render-host-secrets'));
      await adapter.run(step('render-compose-file', promoted ? { promotion_id: PROMO } : {}));
      return host.payloadOf('stack') as Env;
    };
    const held = await run(true);
    expect(held).toEqual(await run(false));
    expect((held['environment'] as Env)['mail__transport']).toBe('SMTP');
  });
});

describe('the plan: release-mail after the first dump, before publishing', () => {
  const promoted = (over: Partial<RegisterEntry> = {}): RegisterEntry => ({
    ...ROW,
    promotionId: PROMO,
    ...over,
  });
  const byId = (steps: ReturnType<typeof buildSteps>, id: StepId) => {
    const found = steps.find((s) => s.id === id);
    if (found === undefined) throw new Error(`no step ${id}`);
    return found;
  };

  it('runs after the import is confirmed and the first dump, and publication waits for it', () => {
    const steps = buildSteps(promoted());
    const order = orderSteps(steps).map((s) => s.id);
    const at = (id: StepId): number => order.indexOf(id);
    expect(at('confirm-import-status')).toBeLessThan(at('enrol-backups'));
    expect(at('enrol-backups')).toBeLessThan(at('release-mail'));
    expect(at('release-mail')).toBeLessThan(at('publish-hostnames'));
    expect(byId(steps, 'publish-hostnames').dependsOn).toContain('release-mail');
    expect(byId(steps, 'release-mail').dependsOn).toContain('create-owner-account');
    expect(byId(steps, 'release-mail').entryPoint).toBe('app-host');
    expect(byId(steps, 'release-mail').scope).toBe('first-deploy');
    expect(byId(steps, 'release-mail').notApplicable).toBeUndefined();
  });

  it('a mail-off promotion has nothing to release, and still publishes', () => {
    const steps = buildSteps(promoted({ mail: false }));
    expect(byId(steps, 'release-mail').notApplicable).toBe('mail-off');
    expect(byId(steps, 'publish-hostnames').notApplicable).toBeUndefined();
    expect(orderSteps(steps).map((s) => s.id)).toContain('publish-hostnames');
  });

  it('a promotion with mail on and no hostname still releases its mail: only mail off is not applicable', () => {
    const steps = buildSteps(promoted({ hostnames: [] }));
    expect(byId(steps, 'release-mail').notApplicable).toBeUndefined();
  });

  it('a direct sign-up has no release-mail step, and the step is a promotion-only step', () => {
    const steps = buildSteps({ ...ROW });
    expect(steps.map((s) => s.id)).not.toContain('release-mail');
    expect(PROMOTION_ONLY_STEP_IDS).toContain('release-mail');
  });
});

describe('through the whole move, with the held mail released before the site is published', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pc-mail-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the release comes after the first dump and before publication, and the run completes', async () => {
    const world = new PromotionWorld();
    expect(await world.runWith(wiredPorts(world, configIn(dir)))).toMatchObject({
      status: 'complete',
    });
    expect(world.released).toBe(true);
    expect(world.published).toBe(true);
    expect(world.invariants()).toEqual([]);
    const at = (suffix: string): number => world.log.findIndex((l) => l.endsWith(`:${suffix}`));
    expect(at('enrol-backups')).toBeLessThan(at('release-mail'));
    expect(at('release-mail')).toBeLessThan(at('publish-hostnames'));
  });

  it('a refused release stops before publishing, and the demo stays drained: the next pass carries the move on', async () => {
    const world = new PromotionWorld();
    world.refuseRelease = true;
    expect(await world.runWith(wiredPorts(world, configIn(dir)))).toMatchObject({
      status: 'stopped',
    });
    expect(world.published).toBe(false);
    expect(world.demoOpen).toBe(false);
    expect(world.failedMarks).toEqual([]);
    world.refuseRelease = false;
    expect(await world.runWith(wiredPorts(world, configIn(dir)))).toMatchObject({
      status: 'complete',
    });
    expect(world.published).toBe(true);
    expect(world.invariants()).toEqual([]);
  });

  it('a refused release is alerted after three stops, as a refused publish is', async () => {
    const world = new PromotionWorld();
    world.refuseRelease = true;
    for (let i = 0; i < 3; i += 1) await world.runWith(wiredPorts(world, configIn(dir)));
    expect(world.alerts.some((a) => /publishing was attempted/.test(a))).toBe(true);
    expect(world.published).toBe(false);
    expect(world.demoOpen).toBe(false);
  });

  it('a mail-off promotion still publishes, with no release sent', async () => {
    const world = new PromotionWorld();
    world.entry = { ...world.entry, mail: false };
    expect(await world.runWith(wiredPorts(world, configIn(dir)))).toMatchObject({
      status: 'complete',
    });
    expect(world.published).toBe(true);
    expect(world.released).toBe(false);
    expect(world.invariants()).toEqual([]);
  });
});

/** The number of the first write with this label, as the world counts its writes in a run that completes. */
async function writeNumberOf(label: string): Promise<number> {
  const world = new PromotionWorld();
  expect(await world.run()).toMatchObject({ status: 'complete' });
  return world.log.filter((l) => l.startsWith('write:')).indexOf(`write:${label}`) + 1;
}

/** One run after another, each a pass of the controller, as a scheduler would make them. */
async function passes(world: PromotionWorld, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await world.run().catch(() => undefined);
}

describe('a release that committed the move is never reopened, and no new import is sent', () => {
  /** Nothing is imported again, and the invariants hold: the one import of the move is the only one. */
  const neverReimported = (world: PromotionWorld): void => {
    expect(world.resets).toBe(0);
    expect(world.importsRun).toBe(1);
    expect(world.invariants()).toEqual([]);
  };
  /** The move stops after the release and before the edge publishes: the failure is in publish-hostnames. */
  const failBeforePublishing = (world: PromotionWorld): void => {
    world.onHostCall = (label) => {
      if (label === 'publish-hostnames') throw new Error('the host is away');
    };
  };

  it('a release that succeeds, then a failure before publishing, then a new approval: no import-reset and no import is sent', async () => {
    const world = new PromotionWorld();
    failBeforePublishing(world);
    await passes(world, 6);
    expect(world.released).toBe(true);
    expect(world.published).toBe(false);
    world.onHostCall = undefined;
    world.freshApproval();
    await passes(world, 6);
    neverReimported(world);
    expect(world.published).toBe(true);
  });

  it('the same when the reply to restack is lost', async () => {
    const world = new PromotionWorld();
    world.loseReleaseReply = true;
    failBeforePublishing(world);
    await passes(world, 6);
    expect(world.released).toBe(true);
    world.onHostCall = undefined;
    world.freshApproval();
    await passes(world, 6);
    neverReimported(world);
    expect(world.published).toBe(true);
  });

  it('killed straight after the publish attempt is appended, then a new approval: no import-reset and no import is sent', async () => {
    const world = new PromotionWorld();
    world.deathAt = await writeNumberOf('ledger:publish-attempt');
    await world.run();
    world.revive();
    world.freshApproval();
    await passes(world, 6);
    neverReimported(world);
    expect(world.published).toBe(true);
  });

  it('killed straight after restack, then a new approval: no import-reset and no import is sent', async () => {
    const world = new PromotionWorld();
    world.deathAt = await writeNumberOf('mail-released');
    await world.run();
    world.revive();
    world.freshApproval();
    await passes(world, 6);
    neverReimported(world);
    expect(world.published).toBe(true);
  });
});

describe('the release is held to the same checks as the steps around it', () => {
  it('the release checks the import has passed at its own drain: a host that no longer reports it stops the release', async () => {
    const world = new PromotionWorld();
    // Armed by the first dump, the tenant record moves back to `awaiting` at the release's own drain.
    let armed = false;
    world.onHostCall = (label) => {
      if (label === 'enrol-backups') armed = true;
      else if (label === 'drain' && armed) {
        armed = false;
        world.tenantRecord = 'awaiting';
      }
    };
    await world.run();
    expect(world.released).toBe(false);
    expect(world.violations).toEqual([]);
    expect(world.published).toBe(false);
    expect(world.demoOpen).toBe(true);
  });

  it('the release drains the demo itself, and does not rely on the step before it', async () => {
    const world = new PromotionWorld();
    world.onHostCall = (label) => {
      if (label === 'enrol-backups') world.demoOpen = true;
    };
    await world.run();
    expect(world.released).toBe(true);
    expect(world.violations).toEqual([]);
  });

  it('the release is one of the steps record-promoted requires: a site whose release is not recorded is not promoted', async () => {
    const world = new PromotionWorld();
    world.hideReleaseRecord = true;
    await world.run();
    expect(world.promoted).toBe(false);
  });
});
