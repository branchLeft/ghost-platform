import type { PublishedHostnames, HoldResult } from './edgeHostnames.js';
import { PermanentStepError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';
import type { StepId } from './plan.js';
import type { EntryClaim, EntryReply } from './tenantEntryHost.js';

/**
 * The adapter for the tenant edge's entry point (`edge`): the one program edge-t runs for the
 * controller's key (`branchleft-edge-entry` in branchLeft/shared-infra, `hetzner/edge-t/entry/`).
 * It serves two plan steps and passes every other step to the entry point the deployment
 * configured for it:
 *
 * - `publish-hostnames`: `publish SLUG`, the tenant's descriptor as one JSON object on standard input.
 * - `withdraw-hostnames`: `withdraw SLUG`, which removes that one tenant's descriptor.
 *
 * The edge's slug is the slot's name: one per tenant, never reissued, and what every other host
 * verb is keyed by. The descriptor is the subset of render-core's `TenantDescriptor` that the edge
 * program and the certificate check read; the controller holds no source for the rest.
 *
 * - The port is the app host's claim, asked for when the step runs. The plan's port is never read,
 *   so recording the host's true number can never change a step's digest.
 * - The edge takes one name per tenant. A tenant with none, several, or a name outside the platform
 *   zone (a connected domain) is refused before anything is sent.
 * - A hostname another tenant holds is refused here, from the controller's own record, and again
 *   by the edge when its program says so. A name is recorded before it is sent and released only
 *   when the edge refused it, or when the tenant's withdraw was confirmed.
 * - The edge's answer is read, not assumed: exit 0 is done; `refused:` with exit 1, and a usage
 *   error, stop the step; anything else (the host's own failure, a status the adapter does not
 *   know, a refusal with no words) is tried again and is never done.
 */

/** The verbs the edge's program accepts: the closed list a request is checked against. */
export const EDGE_ENTRY_VERBS = ['publish', 'withdraw'] as const;
export type EdgeVerb = (typeof EDGE_ENTRY_VERBS)[number];

/** The edge program's exit codes: done, refused (words on stderr, or a failure on the host), usage. */
export const EDGE_EXIT = { done: 0, refused: 1, usage: 2 } as const;

/** One request to the edge program. In production the controller's key running its forced command. */
export interface EdgeEntryTransport {
  send(
    verb: EdgeVerb,
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply>;
}

/** Where the app host's own uid and ports are read from: its `status`, through the tenant entry adapter. */
export interface AppHostClaims {
  claimOf(slug: string): Promise<EntryClaim | null>;
}

export interface EdgeEntryHostOptions {
  readonly transport: EdgeEntryTransport;
  readonly claims: AppHostClaims;
  readonly hostnames: PublishedHostnames;
  /** The app host's private address, which the edge proxies to. */
  readonly appHostIp: string;
  /** The platform zone a tenant's own name sits one label under, e.g. `sites.example.test`. */
  readonly platformZone: string;
  /** Serves every step but the two above. */
  readonly fallback: HostEntryPoint;
}

/** What the edge reads of a tenant: the render-core descriptor's fields of the same names, and `live`. */
// A type alias, not an interface: it is sent as one JSON object, which an interface's type is not.
export type EdgeDescriptor = {
  readonly version: 1;
  readonly kind: 'tenant';
  readonly slug: string;
  readonly siteUrl: string;
  readonly appHostIp: string;
  readonly ports: { readonly a: number; readonly b: number; readonly health: number };
  /** The colour the name is served from. The edge routes to `ports[live]`, default `a`. */
  readonly live: EdgeColour;
  readonly hostname: { readonly kind: 'ours'; readonly sub: string; readonly gated: false };
};

/** The two slot colours. The edge's `live` field names the one a name routes to. */
export type EdgeColour = 'a' | 'b';

/**
 * The descriptor the edge is sent for one tenant. `live` is the colour the name serves from:
 * the controller tracks no colour yet, so publish passes `a`; a colour swap passes the colour it made live.
 */
export function edgeDescriptorOf(
  slot: string,
  hostname: string,
  claim: EntryClaim,
  appHostIp: string,
  platformZone: string,
  live: EdgeColour
): EdgeDescriptor {
  const suffix = `.${platformZone}`;
  return {
    version: DESCRIPTOR_VERSION,
    kind: 'tenant',
    slug: slot,
    siteUrl: `https://${hostname}`,
    appHostIp,
    ports: { a: claim.portA, b: claim.portB, health: claim.portHealth },
    live: live && 'a',
    hostname: { kind: 'ours', sub: hostname.slice(0, -suffix.length), gated: false },
  };
}

const SERVED: ReadonlySet<StepId> = new Set<StepId>(['publish-hostnames', 'withdraw-hostnames']);

/** The edge's own slug rule (`branchleft_edge_entry.py`). */
const EDGE_SLUG = /^[a-z0-9-]{1,63}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ZONE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const PRIVATE_IPV4 =
  /^(10\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})|172\.(1[6-9]|2\d|3[01])\.(\d{1,3})\.(\d{1,3})|192\.168\.(\d{1,3})\.(\d{1,3}))$/;
/** A tenant's backend ports start at 40000 on the app host; the edge takes nothing below 1024. */
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const DETAIL_LIMIT = 150;
const DESCRIPTOR_VERSION = 1;

const isPort = (n: number): boolean => Number.isInteger(n) && n >= MIN_PORT && n <= MAX_PORT;

/** True for a dotted quad of RFC 1918 space with every part in range; the edge refuses anything else. */
export function isPrivateIpv4(address: string): boolean {
  const match = PRIVATE_IPV4.exec(address);
  if (match === null) return false;
  return address.split('.').every((part) => Number(part) <= 255 && String(Number(part)) === part);
}

/** Whether a platform zone is one the adapter will build a name under. */
export const isPlatformZone = (zone: unknown): zone is string =>
  typeof zone === 'string' && zone.length <= 253 && ZONE.test(zone);

/** A line of the edge's message with no control characters, cut short. */
const cleanLine = (text: string): string =>
  text
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, DETAIL_LIMIT);

export class EdgeEntryHost implements HostEntryPoint {
  constructor(private readonly options: EdgeEntryHostOptions) {}

  async run(request: StepRequest): Promise<void> {
    if (!SERVED.has(request.id)) return this.options.fallback.run(request);
    const slot = request.inputs['slot'];
    if (typeof slot !== 'string' || !EDGE_SLUG.test(slot)) {
      throw new PermanentStepError(`step ${request.id} has no slot the edge would accept`);
    }
    if (request.id === 'publish-hostnames') return this.publish(request, slot);
    return this.withdraw(slot);
  }

  private async publish(request: StepRequest, slot: string): Promise<void> {
    const hostname = this.ownName(request.inputs['hostnames']);
    // The host's own number, read now. The plan's port is a register value the host never agreed to.
    const claim = await this.options.claims.claimOf(slot);
    if (claim === null) {
      throw new PermanentStepError(
        'the app host holds no claim for the slot; nothing is published'
      );
    }
    if (![claim.portA, claim.portB, claim.portHealth].every(isPort)) {
      throw new PermanentStepError("the app host's claim carries a port the edge would not take");
    }
    const descriptor = this.descriptorOf(slot, hostname, claim);

    const held: HoldResult = await this.options.hostnames.hold(hostname, slot);
    if (held === 'taken') {
      throw new PermanentStepError('the hostname is already published for another tenant');
    }
    try {
      this.settle('publish', await this.options.transport.send('publish', slot, descriptor));
    } catch (e) {
      // Only a refusal frees a name this call took. A failure may have landed, and the retry
      // must find the name still held.
      if (e instanceof PermanentStepError && held === 'held') {
        await this.options.hostnames.unhold(hostname, slot);
      }
      throw e;
    }
    // One descriptor per tenant: a name this tenant held before is no longer published.
    for (const other of await this.options.hostnames.heldBy(slot)) {
      if (other !== hostname) await this.options.hostnames.unhold(other, slot);
    }
  }

  private async withdraw(slot: string): Promise<void> {
    // Only this slot's file is named, and only this slot's record is released after the edge confirms.
    this.settle('withdraw', await this.options.transport.send('withdraw', slot));
    for (const name of await this.options.hostnames.heldBy(slot)) {
      await this.options.hostnames.unhold(name, slot);
    }
  }

  /** The tenant's one name under the platform zone, or a refusal that names why not. */
  private ownName(value: unknown): string {
    if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string') {
      throw new PermanentStepError(
        'the edge publishes one name for a tenant; this one has none or several'
      );
    }
    const hostname = value[0];
    const suffix = `.${this.options.platformZone}`;
    const sub = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : '';
    if (!LABEL.test(sub)) {
      throw new PermanentStepError(
        'the hostname is not one label under the platform zone; a connected domain is not published here'
      );
    }
    return hostname;
  }

  private descriptorOf(slot: string, hostname: string, claim: EntryClaim): EdgeDescriptor {
    // No colour is tracked on this path yet, so the name is served from colour a.
    return edgeDescriptorOf(
      slot,
      hostname,
      claim,
      this.options.appHostIp,
      this.options.platformZone,
      'a'
    );
  }

  /** Reads the edge's answer. Returns only on done; every other answer throws what the executor needs. */
  private settle(verb: EdgeVerb, reply: EntryReply): void {
    if (reply.code === EDGE_EXIT.done) return;
    const [first = ''] = reply.stderr.split('\n').filter((l) => l !== '');
    if (reply.code === EDGE_EXIT.refused && first.startsWith('refused: ')) {
      const detail = cleanLine(first.slice('refused: '.length));
      throw new PermanentStepError(
        `the edge entry refused ${verb}${detail === '' ? '' : `: ${detail}`}`
      );
    }
    if (reply.code === EDGE_EXIT.usage) {
      throw new PermanentStepError(`the edge entry did not understand ${verb}`);
    }
    // The host's own failure (main reports it as exit 1 with `failed:`, the edge change as exit 3),
    // a status this adapter does not know, or no words: tried again, and never taken as done.
    const detail = cleanLine(first.replace(/^failed: /, ''));
    throw new Error(
      `the edge entry ${verb} did not complete (exit ${String(reply.code)}${detail === '' ? '' : `: ${detail}`})`
    );
  }
}
