import { PermanentStepError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';
import type { StepId } from './plan.js';

/**
 * The adapter for the app host's tenant entry point, the program the host
 * runs for the controller's key (the `tenant_entry` role in
 * branchLeft/shared-infra holds its verbs, order and exit codes). It serves
 * three plan steps and passes every other step to the entry point the
 * deployment configured for it:
 *
 * - `render-host-secrets`: `claim`, then `secrets`.
 * - `render-compose-file`: `stack`, with parameters only. The host builds the
 *   compose file itself from its own template, the claim's uid and ports and
 *   these parameters, judges it, and writes it. The controller never sends
 *   compose text and never an image pin: the first pin is written by
 *   `branchleft-deploy`, after it has verified the image's attestation, in the
 *   plan's `first-deploy` step.
 * - `create-app-host-slot`: `enable`, then `key`.
 * - `create-owner-account`: `owner`, once the unit is enabled: display name, site title,
 *   tagline and address, and colour, never the owner's address (the host's script reads that from the secrets
 *   file; see the README, "The owner"). A run again is answered as already set up.
 * - `release-mail`: `restack` (a promotion's site only), with the provider's own SMTP transport, once
 *   the owner's import has passed and the first dump is taken. A promotion's stack holds mail on
 *   `stub` until then (see `renderComposeFile`).
 *
 * Every step first asks the host how far the slug has got (`status`) and sends only what is
 * left, so a step run again after the host took effect sends nothing twice. The host enforces
 * its own order; this adapter also refuses to enable a unit whose stack is not in place.
 */

/** The verbs the host program accepts. */
export const ENTRY_VERBS = [
  'status',
  'claim',
  'secrets',
  'stack',
  'enable',
  'key',
  'owner',
  // A promotion's site only (shared-infra#1661): writes the awaiting-import record before the stack.
  'await-import',
  // A promotion's site only: replaces an enabled unit's stack and restarts it (`release-mail`).
  'restack',
] as const;
export type EntryVerb = (typeof ENTRY_VERBS)[number];

/** The host program's exit codes: done, refused (a word on stderr), usage, busy, a step failed. */
export const ENTRY_EXIT = { done: 0, refused: 1, usage: 2, busy: 3, failed: 4 } as const;

/** What one request to the host returned. */
export interface EntryReply {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * One request to the host program: `VERB SLUG` and, for a verb that needs more,
 * one JSON object on standard input. In production this is the controller's SSH
 * key running the host's forced command; here it is a port so no key or address
 * is the controller's code. A reply that cannot be had throws.
 */
export interface EntryTransport {
  send(
    verb: EntryVerb,
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply>;
}

/** The uid and ports the host's `claim` gave a slug; the host's own numbers, never the register's. */
export interface EntryClaim {
  readonly uid: number;
  readonly portA: number;
  readonly portB: number;
  readonly portHealth: number;
}

/** The three sizes the host maps to its own cpu, process and file caps. */
export type StackSize = 'small' | 'standard' | 'large';

/** A literal (no `$`), or a reference to a key of the tenant's secrets file. Never a secret value. */
export type EnvironmentValue = string | number | boolean | { readonly secret: string };

/**
 * What a `stack` request may carry, and all of it: the host refuses any other key, a compose
 * text and an image pin included. The adapter sends exactly these three fields.
 */
export interface StackParameters {
  readonly size: StackSize;
  readonly mail: boolean;
  readonly environment: Readonly<Record<string, EnvironmentValue>>;
}

/**
 * What an `owner` request may carry, and all of it: the host refuses any other key. The title
 * and tagline are the customer's own words, in any script.
 */
export interface OwnerParameters {
  /** Which running colour to ask; the owner lives in the tenant's one database, so either does. */
  readonly colour: 'a' | 'b';
  /** The owner's display name, not their address. */
  readonly name: string;
  /** The address Ghost is configured with (`https://` and a host name), as the host's pattern. */
  readonly siteUrl: string;
  readonly siteTitle: string;
  /** Absent when the customer gave none: the host then opens the site with an empty one. */
  readonly tagline?: string;
}

// The host's own patterns (`branchleft_tenant_entry.py`). The owner's display name is printable
// ASCII, not starting with a dash. The site's words are one line in any script, not starting
// with a dash: no control or half character, line separator or change of text direction. The
// sign-up form's rule is the same or stricter, so a value it took is never refused here.
const OWNER_TEXT = /^(?!-)[ -~]+$/;
const SITE_WORDS = /^(?!-)[^\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]+$/u;
const SITE_URL = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?$/;
const OWNER_NAME_LIMIT = 64;
const SITE_TITLE_LIMIT = 120;
const TAGLINE_LIMIT = 200;

/**
 * What the verbs need that the plan's inputs, which carry names and register
 * values and never a secret, do not: the template and values of the tenant's
 * secrets file, the stack's parameters, and the deploy key's public half. A
 * deployment supplies them; each is read only when the verb that needs it is
 * about to be sent, and none is kept. `stack` is given the host's claim, so
 * anything that depends on the uid or a port uses the host's numbers.
 */
export interface TenantEntryInputs {
  /**
   * What the `owner` verb needs besides the secrets file: the site's address (the one Ghost is
   * configured with), the owner's display name and the site's title and tagline. Never the owner's
   * address.
   */
  owner(request: StepRequest): Promise<OwnerParameters>;
  secrets(request: StepRequest): Promise<{
    readonly template: string;
    readonly values: Readonly<Record<string, string>>;
  }>;
  stack(request: StepRequest, claim: EntryClaim): Promise<StackParameters>;
  deployKey(request: StepRequest): Promise<string>;
  /**
   * Called once the host has the tenant's secrets file in place (just written, or found already
   * there), so a deployment can drop any copy it held to get the values there.
   */
  delivered?(request: StepRequest): Promise<void>;
}

export interface TenantEntryHostOptions {
  readonly transport: EntryTransport;
  readonly inputs: TenantEntryInputs;
  /** Serves every step this adapter does not. */
  readonly fallback: HostEntryPoint;
  /** The clock `release-mail` waits on. Absent, the real clock. */
  readonly clock?: EntryClock;
}

/** How far the host says a slug has got. */
export interface SlugStatus {
  readonly claimed: boolean;
  /** The claim's numbers; present exactly when `claimed`. */
  readonly claim: EntryClaim | null;
  readonly volumes: boolean;
  readonly secrets: boolean;
  readonly stack: boolean;
  readonly enabled: boolean;
  readonly slot: boolean;
  /** The unit's state as systemd names it (`active`, `activating`, `failed`...); null on a host that does not print it. */
  readonly unit: string | null;
}

/** The waits and the clock `release-mail` uses, injected so a test does not wait. Production uses the real ones. */
export interface EntryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: EntryClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((done) => setTimeout(done, ms)),
};

/**
 * How often `release-mail` reads the unit's state after its restart: the unit's own RestartSec, 30 s
 * (hetzner/provision/branchleft-compose@.service). The first read waits one of these, since a queued
 * restart has not begun when `restack` returns.
 */
const RELEASE_POLL_MS = 30_000;
/**
 * How long `release-mail` waits for `active`: the unit's own StartLimitIntervalSec, 3600 s. Five starts,
 * each at most TimeoutStartSec (600 s) with RestartSec (30 s) between, end in 5 x 600 + 4 x 30 = 3120 s,
 * so a unit still not active at this limit has not settled.
 */
const RELEASE_LIMIT_MS = 3_600_000;

const SERVED: ReadonlySet<StepId> = new Set<StepId>([
  'render-host-secrets',
  'render-compose-file',
  'create-app-host-slot',
  'create-owner-account',
  'release-mail',
]);

/** The transport a promotion's stack holds mail on until release, and the one it is released to. */
const HELD_TRANSPORT = 'stub';
const RELEASED_TRANSPORT = 'SMTP';

/** A refusal that is only a matter of time: the colour's container is not yet running. */
const RETRIED_REFUSALS: ReadonlySet<string> = new Set(['container-not-running']);

const DETAIL_LIMIT = 150;
const WORD = /^[a-z][a-z-]{0,40}$/;

/** Whether the host takes a site title or tagline: its characters, and their number, not UTF-16 units. */
const isSiteWords = (text: string, limit: number): boolean =>
  SITE_WORDS.test(text) && [...text].length <= limit;

/**
 * In database mode the plan carries the customer's publication name, and it is the site's title;
 * a plan that carries none keeps the stack file's title. A value that is not text is refused as an
 * empty title, which the owner check below turns into a refusal before anything is sent.
 */
function titledBy(request: StepRequest, owner: OwnerParameters): OwnerParameters {
  const name = request.inputs['publication_name'];
  if (name === undefined) return owner;
  return { ...owner, siteTitle: typeof name === 'string' ? name : '' };
}

/** Names what is wrong with the owner parameters, or undefined: the host's own limits, kept here so a bad value stops before it is sent. */
function ownerProblem(owner: OwnerParameters): string | undefined {
  if (owner.colour !== 'a' && owner.colour !== 'b') return 'colour';
  if (!OWNER_TEXT.test(owner.name) || owner.name.length > OWNER_NAME_LIMIT) return 'name';
  if (!isSiteWords(owner.siteTitle, SITE_TITLE_LIMIT)) return 'site title';
  if (owner.tagline !== undefined && !isSiteWords(owner.tagline, TAGLINE_LIMIT)) {
    return 'tagline';
  }
  if (!SITE_URL.test(owner.siteUrl)) return 'site address';
  return undefined;
}

const yes = (lines: ReadonlyMap<string, string>, key: string): boolean => lines.get(key) === 'yes';

function claimOf(lines: ReadonlyMap<string, string>): EntryClaim {
  const number = (key: string): number => {
    const text = lines.get(key);
    if (text === undefined || !/^[0-9]{1,6}$/.test(text)) {
      throw new Error(`the host entry point's status carries no readable ${key}`);
    }
    return Number(text);
  };
  return {
    uid: number('uid'),
    portA: number('port_a'),
    portB: number('port_b'),
    portHealth: number('port_health'),
  };
}

function parseStatus(reply: EntryReply): SlugStatus {
  const lines = new Map<string, string>();
  for (const line of reply.stdout.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) lines.set(line.slice(0, at), line.slice(at + 1));
  }
  // The claim line must say yes or no: any other value, or no line, leaves the reply unreadable.
  const claimedText = lines.get('claimed-here');
  if (claimedText !== 'yes' && claimedText !== 'no') {
    throw new Error('the host entry point answered status with nothing the adapter can read');
  }
  const claimed = claimedText === 'yes';
  // A claimed slot's reply must say whether its secrets are in place: a reply that does not is unreadable.
  const secrets = lines.get('secrets');
  if (claimed && secrets !== 'yes' && secrets !== 'no') {
    throw new Error('the host entry point answered status with no readable secrets line');
  }
  return {
    claimed,
    claim: claimed ? claimOf(lines) : null,
    volumes: yes(lines, 'volumes'),
    secrets: yes(lines, 'secrets'),
    stack: yes(lines, 'stack'),
    enabled: yes(lines, 'enabled'),
    slot: yes(lines, 'slot'),
    unit: lines.get('unit') ?? null,
  };
}

/**
 * Reads claims from the host and does nothing else: the one verb it sends is `status`, which the
 * host answers without changing anything. For a caller that needs the host's numbers and no step,
 * the placement report.
 */
export class StatusClaims {
  constructor(private readonly transport: EntryTransport) {}

  /** The slug's claim, or null for one the host never claimed. A reply that is not a status throws. */
  async claimOf(slug: string): Promise<EntryClaim | null> {
    return (await this.statusOf(slug)).claim;
  }

  /** The slug's status as the host reports it. A failed or unreadable reply throws. */
  async statusOf(slug: string): Promise<SlugStatus> {
    const reply = await this.transport.send('status', slug);
    if (reply.code !== ENTRY_EXIT.done) {
      throw new Error(`tenant entry status failed (exit ${String(reply.code)})`);
    }
    return parseStatus(reply);
  }
}

/** A line of the host's message with no control characters and none of the values the request carried. */
function clean(text: string, withheld: readonly string[]): string {
  let out = text.replace(/\p{Cc}+/gu, ' ');
  // Longest first, and before the addresses: a value that holds another one, or an address, must
  // still be found whole.
  for (const value of [...withheld].sort((a, b) => b.length - a.length)) {
    if (value.length > 0) out = out.split(value).join('[withheld]');
  }
  // An address in a message is withheld whoever's it is: the owner's is never the adapter's to repeat.
  return out.replace(/[^\s@]+@[^\s@]+/g, '[address]').slice(0, DETAIL_LIMIT);
}

export class TenantEntryHost implements HostEntryPoint {
  constructor(private readonly options: TenantEntryHostOptions) {}

  async run(request: StepRequest): Promise<void> {
    if (!SERVED.has(request.id)) return this.options.fallback.run(request);
    const slug = request.inputs['slot'];
    if (typeof slug !== 'string' || slug === '') {
      throw new PermanentStepError(`step ${request.id} has no slot to act on`);
    }
    switch (request.id) {
      case 'render-host-secrets':
        return this.renderHostSecrets(request, slug);
      case 'render-compose-file':
        return this.renderComposeFile(request, slug);
      case 'create-owner-account':
        return this.createOwnerAccount(request, slug);
      case 'release-mail':
        return this.releaseMail(request, slug);
      default:
        return this.createAppHostSlot(request, slug);
    }
  }

  private async renderHostSecrets(request: StepRequest, slug: string): Promise<void> {
    let status = await this.status(slug);
    if (!status.claimed) {
      await this.call('claim', slug);
      status = await this.status(slug);
    }
    if (!status.claimed || !status.volumes) {
      throw new PermanentStepError(
        `the host's claim for ${request.id} is not whole: its volumes are missing`
      );
    }
    if (status.secrets) {
      await this.options.inputs.delivered?.(request);
      return;
    }
    const { template, values } = await this.options.inputs.secrets(request);
    await this.call('secrets', slug, { template, values }, Object.values(values));
    await this.options.inputs.delivered?.(request);
  }

  private async renderComposeFile(request: StepRequest, slug: string): Promise<void> {
    const status = await this.status(slug);
    if (!status.claimed || status.claim === null || !status.secrets) {
      throw new PermanentStepError('the secrets step is not done on the host; no stack is sent');
    }
    if (status.stack) return;
    const parameters = await this.options.inputs.stack(request, status.claim);
    // A site made for a promotion gets its awaiting-import record before its stack is in place,
    // which is before Ghost first starts; the host refuses it once a stack is there. A direct
    // sign-up carries no promotion id and sends nothing more than it always did.
    const promotion = request.inputs['promotion_id'];
    const promoted = typeof promotion === 'string' && promotion !== '';
    // A promotion's site with mail on is held: its stack names the `stub` transport, so nothing
    // leaves while the import runs, until `release-mail` restarts it on SMTP. Refused here, before
    // anything is sent, when the provider's transport is not SMTP: the held stack would differ from
    // the released one in more than the transport, and the host would refuse the release.
    const held = promoted && parameters.mail;
    if (held && parameters.environment['mail__transport'] !== RELEASED_TRANSPORT) {
      throw new PermanentStepError(
        `the stack's mail__transport is not ${RELEASED_TRANSPORT}: a promotion's mail is not held; no stack is sent`
      );
    }
    if (promoted) await this.call('await-import', slug, { promotion });
    // Exactly the three fields, picked here: whatever else a provider returned is not sent.
    await this.call('stack', slug, {
      size: parameters.size,
      mail: parameters.mail,
      environment: held
        ? { ...parameters.environment, mail__transport: HELD_TRANSPORT }
        : parameters.environment,
    });
  }

  /**
   * Releases a promotion's held mail: the same stack with the provider's own SMTP transport, sent as
   * `restack`, which the host checks against the installed stack and restarts. Nothing else changes.
   */
  private async releaseMail(request: StepRequest, slug: string): Promise<void> {
    const promotion = request.inputs['promotion_id'];
    if (typeof promotion !== 'string' || promotion === '') {
      throw new PermanentStepError('release-mail is for a promotion only; no mail is released');
    }
    const status = await this.status(slug);
    if (
      !status.claimed ||
      status.claim === null ||
      !status.secrets ||
      !status.stack ||
      !status.enabled
    ) {
      throw new PermanentStepError(
        'the unit is not enabled on the host with its secrets and stack; no mail is released'
      );
    }
    // An older host does not print the unit's state, so there is nothing to wait on: refused here, before anything is sent.
    if (status.unit === null) {
      throw new PermanentStepError(
        'the host does not report the unit state (an older host); no mail is released'
      );
    }
    const parameters = await this.options.inputs.stack(request, status.claim);
    if (!parameters.mail) {
      throw new PermanentStepError('the stack has mail off; there is no held mail to release');
    }
    if (parameters.environment['mail__transport'] !== RELEASED_TRANSPORT) {
      throw new PermanentStepError(
        `the stack's mail__transport is not ${RELEASED_TRANSPORT}; no mail is released`
      );
    }
    const reply = await this.call('restack', slug, {
      size: parameters.size,
      mail: parameters.mail,
      environment: parameters.environment,
    });
    // A unit that is not running is not restarted, so there is no restart to wait for and no start to see.
    if (reply.stdout.includes('not restarted')) {
      throw new PermanentStepError(
        'the unit is not running on the host, so the release cannot be confirmed'
      );
    }
    await this.awaitActive(slug);
  }

  /**
   * Reads the unit's state until it is `active`: one interval first, since the queued restart has not begun,
   * then one read per interval. `failed`, or the limit, throws a plain error, which the executor tries again.
   * A repeat of `restack` restarts the site again, so nothing here sends one.
   */
  private async awaitActive(slug: string): Promise<void> {
    const clock = this.options.clock ?? REAL_CLOCK;
    await clock.sleep(RELEASE_POLL_MS);
    const started = clock.now();
    for (;;) {
      const unit = (await this.status(slug)).unit;
      if (unit === 'active') return;
      if (unit === 'failed') {
        throw new Error('the unit failed after its mail was released; the release is tried again');
      }
      if (clock.now() - started >= RELEASE_LIMIT_MS) {
        throw new Error(
          `the unit is still ${unit ?? 'unreported'} after the limit; the release is tried again`
        );
      }
      await clock.sleep(RELEASE_POLL_MS);
    }
  }

  private async createAppHostSlot(request: StepRequest, slug: string): Promise<void> {
    const status = await this.status(slug);
    if (!status.claimed || !status.secrets || !status.stack) {
      throw new PermanentStepError(
        'the stack is not in place on the host; the unit is not enabled'
      );
    }
    if (!status.enabled) await this.call('enable', slug);
    if (status.slot) return;
    const publicKey = await this.options.inputs.deployKey(request);
    await this.call('key', slug, { public_key: publicKey }, [publicKey]);
  }

  private async createOwnerAccount(request: StepRequest, slug: string): Promise<void> {
    const status = await this.status(slug);
    if (!status.claimed || !status.secrets || !status.stack || !status.enabled) {
      throw new PermanentStepError(
        'the unit is not enabled on the host with its secrets and stack; no owner is created'
      );
    }
    const owner = titledBy(request, await this.options.inputs.owner(request));
    const problem = ownerProblem(owner);
    if (problem !== undefined) throw new PermanentStepError(`the owner's ${problem} is not usable`);
    // Exactly these fields, picked here; a tagline only when there is one, since a host program
    // older than the field refuses a key it does not know. The owner's address is the host script's to read from
    // the tenant's secrets file; this step has no input, field or log line for it.
    const words = [owner.siteTitle, ...(owner.tagline === undefined ? [] : [owner.tagline])];
    await this.call(
      'owner',
      slug,
      {
        colour: owner.colour,
        name: owner.name,
        site_url: owner.siteUrl,
        site_title: owner.siteTitle,
        ...(owner.tagline !== undefined && { tagline: owner.tagline }),
      },
      words
    );
  }

  /**
   * The uid and ports the host gave a slug, read from its status, or null for a slug it never
   * claimed. For a deployment's other steps (the edge's port, for one), which must use the host's
   * numbers and not the register's.
   */
  async claimOf(slug: string): Promise<EntryClaim | null> {
    return (await this.status(slug)).claim;
  }

  private async status(slug: string): Promise<SlugStatus> {
    return parseStatus(await this.call('status', slug));
  }

  /** Sends one request and returns the reply, or throws what the executor needs to retry or stop. */
  private async call(
    verb: EntryVerb,
    slug: string,
    payload?: Readonly<Record<string, unknown>>,
    withheld: readonly string[] = []
  ): Promise<EntryReply> {
    const reply = await this.options.transport.send(verb, slug, payload);
    if (reply.code === ENTRY_EXIT.done) return reply;
    const [first = '', ...rest] = reply.stderr.split('\n').filter((l) => l !== '');
    if (reply.code === ENTRY_EXIT.refused) {
      const word = first.replace(/^refused: /, '');
      const named = WORD.test(word) ? word : 'unreadable';
      const detail = clean(rest.join('; '), withheld);
      if (RETRIED_REFUSALS.has(named))
        throw new Error(`tenant entry ${verb} refused with ${named}`);
      throw new PermanentStepError(
        `tenant entry refused ${verb} with ${named}${detail === '' ? '' : ` (${detail})`}`
      );
    }
    if (reply.code === ENTRY_EXIT.usage) {
      throw new PermanentStepError(`tenant entry did not understand ${verb}`);
    }
    // Busy, a step that failed on the host, or a code this adapter does not know: try again.
    const what = reply.code === ENTRY_EXIT.busy ? 'is busy' : `failed (${clean(first, withheld)})`;
    throw new Error(`tenant entry ${verb} ${what}`);
  }
}
