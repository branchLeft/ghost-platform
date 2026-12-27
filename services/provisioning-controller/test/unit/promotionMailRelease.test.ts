import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  type EntryReply,
  type EntryTransport,
  type EntryVerb,
  type OwnerParameters,
  type StackParameters,
  type TenantEntryInputs,
} from '../../src/tenantEntryHost.js';
import type { StepRequest } from '../../src/executePorts.js';
import { NOW, PROMO as MOVE_ID, PromotionWorld } from '../support/promotionWorld.js';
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

const adapterFor = (host: Host, holder: { params: StackParameters }): TenantEntryHost =>
  new TenantEntryHost({
    transport: host,
    inputs: providerFor(holder),
    fallback: { run: async () => undefined },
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

describe('release-mail sends restack once, and returns when the host accepted it', () => {
  /** A promoted site, enabled, its stack in place: the release is next. */
  async function readyToRelease(host: Host): Promise<TenantEntryHost> {
    const adapter = adapterFor(host, { params: PARAMS });
    await adapter.run(step('render-host-secrets'));
    await adapter.run(step('render-compose-file', { promotion_id: PROMO }));
    host.enabled = true;
    return adapter;
  }
  const releaseStep = (): StepRequest => step('release-mail', { promotion_id: PROMO });
  const restacks = (host: Host): number => host.verbs.filter((v) => v === 'restack').length;

  it('sends restack once, and reads nothing after it: the waiting is the controller’s, on later passes', async () => {
    const host = new Host();
    const adapter = await readyToRelease(host);
    await adapter.run(releaseStep());
    expect(restacks(host)).toBe(1);
    expect(host.sent[host.sent.length - 1]?.verb).toBe('restack');
  });

  it('an older host that prints no unit line is refused before anything is sent', async () => {
    const host = new Host();
    const adapter = await readyToRelease(host);
    host.unit = null;
    const attempt = adapter.run(releaseStep());
    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/unit state/);
    expect(restacks(host)).toBe(0);
  });

  it('a restack that says the unit is not running is a permanent refusal', async () => {
    const host = new Host();
    const adapter = await readyToRelease(host);
    host.restackReply =
      'compose.yml replaced\nnot restarted: not running, the file is read at its next start\n';
    const attempt = adapter.run(releaseStep());
    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/not running/);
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
    expect(await untilComplete(world, dir)).toMatchObject({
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
    expect(await untilComplete(world, dir)).toMatchObject({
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

/** The number of the first write with this label, as the world counts its writes in the first pass of a run. */
async function writeNumberOf(label: string): Promise<number> {
  const world = new PromotionWorld();
  await world.run();
  return world.log.filter((l) => l.startsWith('write:')).indexOf(`write:${label}`) + 1;
}

/** One run after another, each a pass of the controller, as a scheduler would make them. */
async function passes(world: PromotionWorld, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await world.run().catch(() => undefined);
}

/**
 * Passes through the real wiring until one completes: the restack goes out on one pass, and the unit is
 * confirmed `active` on a later one.
 */
async function untilComplete(
  world: PromotionWorld,
  root: string,
  at: Date = NOW
): Promise<Awaited<ReturnType<PromotionWorld['runWith']>>> {
  let result: Awaited<ReturnType<PromotionWorld['runWith']>> = 'died';
  for (let i = 0; i < 4; i += 1) {
    result = await world.runWith(wiredPorts(world, configIn(root), {}, at));
    if (result !== 'died' && result.status === 'complete') break;
  }
  return result;
}

/** The steps of one promotion's ledger, in order, as the file holds them. */
function ledgerSteps(root: string): string[] {
  const path = join(configIn(root).promotionDir, `ledger-${MOVE_ID}.jsonl`);
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { step: string }).step);
}

describe('the held mail: sent once, then the unit is asked on later passes', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pc-mail-ask-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  /** An hour and a minute after the move began: past the release's one-hour wait. */
  const LATER = new Date(NOW.getTime() + 61 * 60_000);
  const pass = (world: PromotionWorld, at: Date = NOW) =>
    world.runWith(wiredPorts(world, configIn(dir), {}, at));
  const restacks = (world: PromotionWorld): number => world.calls('app-host:release-mail').length;

  it('the first pass sends one restack, ends pending and publishes nothing', async () => {
    const world = new PromotionWorld();
    expect(await pass(world)).toMatchObject({
      status: 'stopped',
      stoppedAt: { reason: 'step-pending' },
    });
    expect(restacks(world)).toBe(1);
    expect(world.published).toBe(false);
    expect(world.alerts).toEqual([]);
  });

  it('the next pass, with the unit active, sends no restack and publishes', async () => {
    const world = new PromotionWorld();
    await pass(world);
    expect(await pass(world)).toMatchObject({ status: 'complete' });
    expect(restacks(world)).toBe(1);
    expect(world.published).toBe(true);
    expect(world.invariants()).toEqual([]);
  });

  it('a unit still activating for several passes sends no restack, alerts nothing, and counts no stop', async () => {
    const world = new PromotionWorld();
    world.unitStates = ['activating'];
    await pass(world);
    for (let i = 0; i < 3; i += 1) {
      expect(await pass(world)).toMatchObject({
        status: 'stopped',
        stoppedAt: { reason: 'step-pending' },
      });
    }
    expect(world.unitAsks).toHaveLength(3);
    expect(restacks(world)).toBe(1);
    expect(world.alerts).toEqual([]);
    expect(ledgerSteps(dir)).not.toContain('stopped-after-publish');
    expect(ledgerSteps(dir)).not.toContain('failure');
    expect(world.demoOpen).toBe(false);
    expect(world.published).toBe(false);
  });

  it('a unit that is not active an hour after the release stops the move like any other stop, and then alerts', async () => {
    const world = new PromotionWorld();
    world.unitStates = ['activating'];
    await pass(world);
    for (let i = 0; i < 4; i += 1) await pass(world, LATER);
    expect(ledgerSteps(dir)).toContain('stopped-after-publish');
    expect(world.alerts.some((a) => /publishing was attempted/.test(a))).toBe(true);
    expect(world.published).toBe(false);
    expect(world.demoOpen).toBe(false);
    expect(world.failedMarks).toEqual([]);
    expect(world.resets).toBe(0);
    expect(world.importsRun).toBe(1);
    expect(restacks(world)).toBe(1);
  });

  it('a unit that failed after its mail was released alerts after the usual stops, with no import, no reset and the demo closed', async () => {
    const world = new PromotionWorld();
    world.unitStates = ['failed'];
    await pass(world);
    for (let i = 0; i < 4; i += 1) await pass(world);
    expect(ledgerSteps(dir)).toContain('stopped-after-publish');
    expect(world.alerts.some((a) => /publishing was attempted/.test(a))).toBe(true);
    expect(world.published).toBe(false);
    expect(world.demoOpen).toBe(false);
    expect(world.failedMarks).toEqual([]);
    expect(world.resets).toBe(0);
    expect(world.importsRun).toBe(1);
    expect(restacks(world)).toBe(1);
  });

  it('a reply lost after the host took the restack: the executor retry sends no second, and the next pass sends one more', async () => {
    const world = new PromotionWorld();
    world.loseReleaseReply = true;
    expect(await pass(world)).toMatchObject({
      status: 'stopped',
      stoppedAt: { reason: 'step-pending' },
    });
    expect(restacks(world)).toBe(1);
    await pass(world);
    expect(restacks(world)).toBe(2);
  });

  it('a host that fails every release is asked once per pass, and a person is alerted at the third stop', async () => {
    const world = new PromotionWorld();
    let asked = 0;
    world.onHostCall = (label) => {
      if (label === 'release-mail') {
        asked += 1;
        throw new Error('the host is away');
      }
    };
    for (let i = 1; i <= 2; i += 1) {
      expect(await pass(world)).toMatchObject({
        status: 'stopped',
        stoppedAt: { reason: 'step-pending' },
      });
      expect(asked).toBe(i);
    }
    expect(world.alerts).toEqual([]);
    await pass(world);
    expect(asked).toBe(3);
    expect(world.alerts.some((a) => /publishing was attempted.*release-mail/.test(a))).toBe(true);
    expect(ledgerSteps(dir)).not.toContain('mail-release-sent');
    expect(world.published).toBe(false);
    expect(world.demoOpen).toBe(false);
    expect(world.importsRun).toBe(1);
  });

  it('a death after the restack, before its record: the next pass sends one more, and the move completes', async () => {
    const world = new PromotionWorld();
    world.deathAt = await writeNumberOf('mail-released');
    await world.run();
    world.revive();
    await passes(world, 4);
    expect(restacks(world)).toBe(2);
    expect(world.published).toBe(true);
    expect(world.invariants()).toEqual([]);
  });
});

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
