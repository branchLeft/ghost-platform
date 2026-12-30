import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeDomain } from './headerFromScope.js';
import type { Logger } from './log.js';

/** One host this collector may drain. `id` is the descriptor's own slug -- stable across refreshes, unlike the array position. */
export interface DrainTarget {
  readonly id: string;
  readonly baseUrl: string;
  /** The sending target the descriptor names for this host's mail (`mx1` when it names none). Read only by the resolver in sendingTarget.ts. */
  readonly route: MailRoute;
  /** The host's Sweego messages per UTC month: present exactly when `route` is `sweego`, as a positive integer. */
  readonly sweegoAllowance?: number;
  /** Set (true) only for a demo host, which never sends through Sweego. Absent for a tenant. */
  readonly demo?: true;
  /**
   * The one domain this host's mail may be sent from: a tenant's own sending
   * domain from the descriptor's `mail.identity`, or the shared demo mail
   * domain for a demo. Present for a tenant that names one, and absent for a
   * tenant with `sitesParent` (see below). Absent for a demo when no demo mail
   * domain is configured; the header From check then holds that host's mail.
   */
  readonly sendingDomain?: string;
  /**
   * The parent domain of a host that holds many sites, from the descriptor's
   * `mail.identity` of `{ "kind": "sites", "parent": "<domain>" }`, normalised.
   * Set instead of `sendingDomain`: each message is then held to the site that
   * signed in for it, one label directly under this parent (see `scopeOf` in
   * headerFromScope.ts). Never set for a demo.
   */
  readonly sitesParent?: string;
  /**
   * A demo's own sender local part (the descriptor's `mail.identity.localPart`):
   * the one local part its mail may leave under on the demo mail domain. Only
   * ever set for a demo whose descriptor carries a well-formed one; absent, the
   * demo's mail is held. Never set for a tenant.
   */
  readonly senderLocalPart?: string;
  /**
   * The one address a demo may send to: the prospect's own claimed address,
   * the descriptor's `ownerEmail`, lower-cased. A personal address: it is
   * never logged. Absent (a missing or unreadable `ownerEmail`), every
   * recipient is refused. Never set for a tenant.
   */
  readonly ownerEmail?: string;
  /**
   * The slot's invited addresses (the descriptor's `approvedRecipients`), each
   * lower-cased and well-formed; malformed entries are dropped. Only this slot's
   * own list admits a recipient beside `ownerEmail`. Absent or empty: none.
   */
  readonly approvedRecipients?: readonly string[];
  /** A demo's own per-slot ceiling, the descriptor's `mail.ceiling`: a whole number, zero allowed. Absent, the collector's default applies. */
  readonly mailCeiling?: number;
}

/** The sending targets a descriptor's `mail.route.primary` may name. Mirrors render-core's `MailRoute`; this service keeps its own shape check rather than import render-core. */
export type MailRoute = 'mx1' | 'sweego';

export const MAIL_ROUTES: readonly string[] = ['mx1', 'sweego'];
const DEFAULT_MAIL_ROUTE: MailRoute = 'mx1';
// Mirrors render-core's MAX_SWEEGO_ALLOWANCE; a sanity ceiling, not a plan size.
export const MAX_SWEEGO_ALLOWANCE = 100_000_000;

/** What a descriptor's `mail.route` says: the target, and the allowance that goes with `sweego`. */
interface ReadRoute {
  readonly route: MailRoute;
  readonly sweegoAllowance?: number;
}

/**
 * What collectorLoop.ts actually depends on -- narrower than the concrete
 * `DescriptorTargetStore` class, so a test can drive the collector loop's
 * own membership logic (the reconcile/retire behaviour) against a plain
 * test double without also having to fake a descriptor directory on disk.
 * `DescriptorTargetStore` is this interface's one production
 * implementation, and the one place that is allowed to decide `targets`
 * from anything other than the tenant/demo descriptor.
 */
export interface TargetStore {
  readonly targets: readonly DrainTarget[];
  readonly isStale: boolean;
  refresh(): Promise<void>;
}

export interface DescriptorTargetStoreOptions {
  readonly descriptorDir: string;
  /**
   * `http` by default, so a purely local proof (a plain fake shim server)
   * needs no TLS setup -- but not hardcoded, because the one shim actually
   * live today is reachable only as `https://mx1.branchleft.co.uk:8443`
   * (Caddy's TLS front; the shim's own `127.0.0.1:8825`/container `:8080`
   * are both loopback-only -- verified against shared-infra's
   * `mail/provision/shim-compose.yml` and `Caddyfile` on `origin/main`).
   * See the PR body's runbook for what this collector's first real
   * deployment has to set it to.
   */
  readonly shimScheme: string;
  readonly shimPort: number;
  readonly maxStalenessMs: number;
  readonly log: Logger;
  readonly now?: () => number;
  /** The platform's shared demo mail domain: the sending domain of every demo host, which a demo descriptor does not carry. */
  readonly demoMailDomain?: string;
}

/**
 * A named, thrown error -- not just a log line -- because "which of two
 * descriptors wins" is not a decision this store is willing to make
 * silently. `collectorLoop.ts`'s `reconcile()` keys its running drain
 * loops by `target.id` (the slug); two descriptor files sharing one would
 * mean only the first-seen ever gets a loop, and the second's host would
 * never be drained despite being named in a live, well-shaped descriptor
 * -- exactly the failure LLD-6 §09 exists to prevent, just reached through
 * a duplicate rather than an absence.
 */
export class DuplicateDescriptorSlugError extends Error {
  constructor(
    readonly slug: string,
    readonly firstFile: string,
    readonly duplicateFile: string
  ) {
    super(
      `Duplicate descriptor slug "${slug}": already seen in "${firstFile}", seen again in "${duplicateFile}"`
    );
    this.name = 'DuplicateDescriptorSlugError';
  }
}

/**
 * A minimal, local shape check -- not render-core's `validate()`, the same
 * choice odask's DescriptorStore makes and for the same reason: `validate`
 * enforces cross-field invariants that are the harness's job to have
 * already run before a descriptor reaches this directory. What this
 * service needs is narrower: is the descriptor shaped enough to name one
 * live host, so a corrupt or half-written file is excluded from the drain
 * list rather than crashing the refresh.
 */
function hasValidShapeForDraining(value: unknown): value is {
  kind: 'demo' | 'tenant';
  slug: string;
  appHostIp: string;
  expiresAt: string | null;
} {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { kind, slug, appHostIp, expiresAt } = value as Record<string, unknown>;
  if (kind !== 'demo' && kind !== 'tenant') {
    return false;
  }
  if (typeof slug !== 'string' || slug.length === 0) {
    return false;
  }
  if (typeof appHostIp !== 'string' || appHostIp.length === 0) {
    return false;
  }
  if (expiresAt !== null && typeof expiresAt !== 'string') {
    return false;
  }
  return true;
}

/**
 * `mx1` when the descriptor carries no `mail.route`; otherwise the named
 * target, or `undefined` when the route is present but not exactly
 * `{ primary: "mx1" }` or `{ primary: "sweego", sweegoAllowance: <positive
 * integer> }`, or when a demo names `sweego`. An undefined result makes the
 * descriptor malformed, so the host is not drained rather than guessed at.
 * See ../README.md#descriptortargets-mail-route.
 */
function readMailRoute(kind: 'demo' | 'tenant', raw: object): ReadRoute | undefined {
  const mail = (raw as { mail?: unknown }).mail;
  if (typeof mail !== 'object' || mail === null || !('route' in mail) || mail.route === undefined) {
    return { route: DEFAULT_MAIL_ROUTE };
  }
  const route = mail.route;
  if (typeof route !== 'object' || route === null || Array.isArray(route)) {
    return undefined;
  }
  const { primary, sweegoAllowance } = route as { primary?: unknown; sweegoAllowance?: unknown };
  const keys = Object.keys(route);
  if (
    typeof primary !== 'string' ||
    keys.some((key) => key !== 'primary' && key !== 'sweegoAllowance')
  ) {
    return undefined;
  }
  if (!MAIL_ROUTES.includes(primary) || (kind === 'demo' && primary !== 'mx1')) {
    return undefined;
  }
  if (primary === 'mx1') {
    return sweegoAllowance === undefined && keys.length === 1 ? { route: 'mx1' } : undefined;
  }
  if (
    typeof sweegoAllowance !== 'number' ||
    !Number.isSafeInteger(sweegoAllowance) ||
    sweegoAllowance <= 0 ||
    sweegoAllowance > MAX_SWEEGO_ALLOWANCE
  ) {
    return undefined;
  }
  return { route: 'sweego', sweegoAllowance };
}

/**
 * The sending domain a descriptor's `mail.identity` names for a tenant. A demo
 * descriptor carries only a local part (the domain is the platform's shared
 * demo mail domain, which the collector is configured with), and a tenant
 * descriptor whose identity is a demo's, is unreadable, or names a domain that
 * is not a plain hostname (the header From check could never match it) names
 * no domain.
 */
function readSendingDomain(
  kind: 'demo' | 'tenant',
  raw: object,
  demoMailDomain: string | undefined
): string | undefined {
  const mail = (raw as { mail?: unknown }).mail;
  const identity =
    typeof mail === 'object' && mail !== null
      ? (mail as { identity?: unknown }).identity
      : undefined;
  if (typeof identity !== 'object' || identity === null) {
    return kind === 'demo' ? demoMailDomain : undefined;
  }
  const { kind: identityKind, domain } = identity as { kind?: unknown; domain?: unknown };
  if (kind === 'demo') {
    return identityKind === 'demo' ? demoMailDomain : undefined;
  }
  return identityKind === 'tenant' && typeof domain === 'string' && normalizeDomain(domain) !== null
    ? domain
    : undefined;
}

/**
 * The parent domain a tenant descriptor's `mail.identity` names for a host
 * whose sites all send under it: `{ "kind": "sites", "parent": "<domain>" }`,
 * with exactly those two keys. The parent is normalised, and must be a plain
 * hostname with at least one dot. Anything else names no parent, and the host
 * is refused like a tenant with no identity. A demo never has one.
 */
function readSitesParent(kind: 'demo' | 'tenant', raw: object): string | undefined {
  if (kind !== 'tenant') {
    return undefined;
  }
  const mail = (raw as { mail?: unknown }).mail;
  const identity =
    typeof mail === 'object' && mail !== null
      ? (mail as { identity?: unknown }).identity
      : undefined;
  if (typeof identity !== 'object' || identity === null || Array.isArray(identity)) {
    return undefined;
  }
  const { kind: identityKind, parent } = identity as { kind?: unknown; parent?: unknown };
  if (
    identityKind !== 'sites' ||
    typeof parent !== 'string' ||
    Object.keys(identity).length !== 2
  ) {
    return undefined;
  }
  const normalised = normalizeDomain(parent);
  if (
    normalised === null ||
    !normalised.includes('.') ||
    normalised.split('.').some((label) => label === '')
  ) {
    return undefined;
  }
  return normalised;
}

// The shape render-core accepts for a demo's local part (validate.ts), bounded
// on both sides of the boundary character.
const LOCAL_PART_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const MAX_ADDRESS_LENGTH = 254;
// Characters that make an address more than one plain mailbox, or read
// differently by different parsers. Written as a loop so no control character
// sits in a regular expression (no-control-regex).
const ADDRESS_SPECIALS = ',;<>()"\\[]';

/**
 * A recipient address as it is compared: lower-cased, and `null` unless it
 * names exactly one plain mailbox (one '@', a dotted domain, no whitespace,
 * control character, comma, angle bracket, quote or bracket). The one function
 * reads both the descriptor's owner address and a drained message's recipient,
 * so the two are compared in one spelling.
 */
export function normalizeRecipient(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ADDRESS_LENGTH) {
    return null;
  }
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || ADDRESS_SPECIALS.includes(char)) {
      return null;
    }
  }
  const lower = raw.toLowerCase();
  const at = lower.indexOf('@');
  if (at <= 0 || at !== lower.lastIndexOf('@')) {
    return null;
  }
  const domain = lower.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1 ? lower : null;
}

/** What a demo descriptor says about its own slot: the pieces the demo containment reads. Empty for a tenant. */
function readDemoSlot(
  kind: 'demo' | 'tenant',
  raw: object
): Pick<DrainTarget, 'senderLocalPart' | 'ownerEmail' | 'approvedRecipients' | 'mailCeiling'> {
  if (kind !== 'demo') {
    return {};
  }
  const { ownerEmail, mail, approvedRecipients } = raw as {
    ownerEmail?: unknown;
    mail?: unknown;
    approvedRecipients?: unknown;
  };
  const invited = Array.isArray(approvedRecipients)
    ? approvedRecipients
        .map((entry) => normalizeRecipient(entry))
        .filter((entry): entry is string => entry !== null)
    : [];
  const mailObject =
    typeof mail === 'object' && mail !== null ? (mail as Record<string, unknown>) : {};
  const identity = mailObject.identity;
  const localPart =
    typeof identity === 'object' && identity !== null
      ? (identity as { kind?: unknown; localPart?: unknown })
      : undefined;
  const senderLocalPart =
    localPart?.kind === 'demo' &&
    typeof localPart.localPart === 'string' &&
    LOCAL_PART_PATTERN.test(localPart.localPart)
      ? localPart.localPart
      : undefined;
  const owner = normalizeRecipient(ownerEmail);
  const ceiling = mailObject.ceiling;
  return {
    ...(senderLocalPart === undefined ? {} : { senderLocalPart }),
    ...(owner === null ? {} : { ownerEmail: owner }),
    ...(invited.length === 0 ? {} : { approvedRecipients: invited }),
    ...(typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling >= 0
      ? { mailCeiling: ceiling }
      : {}),
  };
}

function isLive(expiresAt: string | null, nowMs: number): boolean {
  if (expiresAt === null) {
    return true;
  }
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isNaN(expiresAtMs) ? false : expiresAtMs > nowMs;
}

/**
 * The drain list this collector's whole design turns on (LLD-6 §09): a
 * host absent, expired or malformed on disk contributes no target,
 * however reachable it still is on the network.
 * See ../README.md#descriptortargets-descriptortargetstore.
 */
export class DescriptorTargetStore implements TargetStore {
  private current: readonly DrainTarget[] = [];
  private readonly descriptorDir: string;
  private readonly shimScheme: string;
  private readonly shimPort: number;
  private readonly maxStalenessMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly demoMailDomain: string | undefined;
  private lastGoodRefreshAtMs: number | null = null;
  // Guards against two refreshes racing -- see odask's DescriptorStore for
  // why this must not be `async` (an `async` fn always allocates a new
  // Promise even when returning an existing one, which would defeat the
  // point of a second caller joining the first read).
  private inFlight: Promise<void> | null = null;

  constructor(options: DescriptorTargetStoreOptions) {
    this.descriptorDir = options.descriptorDir;
    this.shimScheme = options.shimScheme;
    this.shimPort = options.shimPort;
    this.maxStalenessMs = options.maxStalenessMs;
    this.log = options.log;
    this.now = options.now ?? Date.now;
    this.demoMailDomain = options.demoMailDomain;
  }

  /** Fails closed once the last successful read is further in the past than `maxStalenessMs` -- including at boot, before any refresh has ever succeeded. */
  get targets(): readonly DrainTarget[] {
    if (this.isStale) {
      return [];
    }
    return this.current;
  }

  get isStale(): boolean {
    return (
      this.lastGoodRefreshAtMs === null ||
      this.now() - this.lastGoodRefreshAtMs > this.maxStalenessMs
    );
  }

  refresh(): Promise<void> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const run = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async doRefresh(): Promise<void> {
    let files: string[];
    try {
      files = (await readdir(this.descriptorDir)).filter((name) => name.endsWith('.json'));
    } catch (error) {
      this.log.warn('descriptor_dir_unreadable', { error: (error as Error).message });
      return;
    }

    const nowMs = this.now();
    const next: DrainTarget[] = [];
    const seenSlugs = new Map<string, string>(); // slug -> the file it was first seen in
    for (const file of files) {
      const full = path.join(this.descriptorDir, file);
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(full, 'utf8'));
      } catch (error) {
        this.log.warn('descriptor_unreadable', { file, error: (error as Error).message });
        continue;
      }
      if (!hasValidShapeForDraining(raw)) {
        this.log.warn('descriptor_malformed', { file });
        continue;
      }
      const mailRoute = readMailRoute(raw.kind, raw);
      if (mailRoute === undefined) {
        this.log.warn('descriptor_malformed', { file });
        continue;
      }
      if (!isLive(raw.expiresAt, nowMs)) {
        continue;
      }
      const sendingDomain = readSendingDomain(raw.kind, raw, this.demoMailDomain);
      const sitesParent = readSitesParent(raw.kind, raw);
      if (raw.kind === 'tenant' && sendingDomain === undefined && sitesParent === undefined) {
        // A tenant with no sending domain or sites parent can send nothing: every
        // message would be held at the header From check (`from-scope-unknown`),
        // one quiet warning per message. Refused here instead, at the one place the
        // descriptor is read, with an error naming the file and slug; the host
        // is not drained and its mail waits at its spool until the descriptor
        // carries `mail.identity`. See ../README.md#header-from-scope.
        this.log.error('descriptor_tenant_identity_missing', { file, slug: raw.slug });
        continue;
      }
      const firstFile = seenSlugs.get(raw.slug);
      if (firstFile !== undefined) {
        // Refuses the WHOLE batch rather than pick a winner, and throws
        // rather than logs, so a duplicate fails closed at load instead of
        // silently adopting one of two ambiguous descriptors.
        // See ../README.md#descriptortargets-duplicate-slug-handling.
        const err = new DuplicateDescriptorSlugError(raw.slug, firstFile, file);
        this.log.warn('duplicate_descriptor_slug', {
          slug: err.slug,
          firstFile: err.firstFile,
          duplicateFile: err.duplicateFile,
        });
        throw err;
      }
      seenSlugs.set(raw.slug, file);
      next.push({
        id: raw.slug,
        baseUrl: `${this.shimScheme}://${raw.appHostIp}:${this.shimPort}`,
        route: mailRoute.route,
        ...(mailRoute.sweegoAllowance === undefined
          ? {}
          : { sweegoAllowance: mailRoute.sweegoAllowance }),
        ...(raw.kind === 'demo' ? { demo: true as const } : {}),
        ...(sendingDomain === undefined ? {} : { sendingDomain }),
        ...(sitesParent === undefined ? {} : { sitesParent }),
        ...readDemoSlot(raw.kind, raw),
      });
    }
    this.current = next;
    this.lastGoodRefreshAtMs = nowMs;
  }
}
