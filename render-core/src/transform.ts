/**
 * The demo-to-tenant promotion transform: moves exactly the five unions
 * (`database`, `media`, `hostname`, `gate`, `backup`), `mail`'s sending
 * identity, and three per-kind scalars (`limits`, `caps`, `expiresAt`).
 * Everything else, `slug` above all, survives unchanged. See
 * transform.md#promotion-transform-overview for what this function
 * deliberately never decides.
 */

import type { AbsoluteUrl, Port } from './brand.js';
import { FieldValidationError } from './brand.js';
import type { LimitsSpec, SendingIdentitySpec, TenantDescriptor } from './descriptor.js';
import { databaseAndUserName } from './naming.js';
import { mediaBucketName } from './media.js';
import type { ZoneConfig } from './validate.js';

/** Everything a promotion supplies that this schema cannot derive from the
 * demo descriptor's own fields -- see the module doc comment. `limits`,
 * `mediaResize` and `mediaSrcsets` have no default for the same reason
 * `databaseHost` has none: each is a real tier/operational decision, and
 * every value including "uncapped" is itself one tier's answer, not a
 * tier-neutral fallback. */
export interface PromotionTargets {
  readonly databaseHost: string;
  readonly databasePort: Port;
  readonly mediaEndpoint: string;
  readonly mediaRegion: string;
  readonly mediaResize: boolean;
  readonly mediaSrcsets: boolean;
  readonly backupEncryptionRecipient: string;
  readonly limits: LimitsSpec;
  /** Shaped exactly as `SendingIdentitySpec`'s `tenant` arm, `kind` held
   * back: `transform()` is the one place that writes `kind: 'tenant'`,
   * the same way it writes `database.kind`/`media.kind` rather than taking
   * them as promotion input. */
  readonly mailIdentity: Omit<Extract<SendingIdentitySpec, { readonly kind: 'tenant' }>, 'kind'>;
  /** The tenant's own mail ceilings and enablement (LLD-6 §09) -- never the
   * demo's. See the module doc comment: this repo's own fixtures already
   * model both ceilings as tier-differentiated, so there is no tier-neutral
   * default, the same reason `limits` has none. */
  readonly mailEnabled: boolean;
  readonly mailCeiling: number;
  readonly mailEstateCeiling: number;
}

/**
 * The top-level `TenantDescriptor` fields a promotion may legitimately
 * change: the five unions LLD-1 §06 names, plus `mail`'s sending identity
 * (LLD-6 §09) and the three per-kind scalars. `kind` and `siteUrl` are
 * folded in here too rather than tracked as a
 * separate bucket -- `kind` is the discriminant the whole transform exists
 * to flip, and `siteUrl` is `validate()`'s own single-cause consequence of
 * `hostname` changing (`checkSiteUrlMatchesHostname`), never an
 * independent union of its own.
 */
export const ATTRIBUTABLE_PROMOTION_FIELDS: ReadonlySet<keyof TenantDescriptor> = new Set([
  'kind',
  'database',
  'media',
  'hostname',
  'gate',
  'backup',
  'mail',
  'siteUrl',
  'limits',
  'caps',
  'expiresAt',
  // Dropped below: the trial visitor's title stays in the site's own database.
  'siteTitle',
]);

/** Thrown by `assertAttributablePromotionDiff`, naming every field the
 * attributable set does not cover -- a name, a slug-derived path or a
 * volume identity chief among them (LLD-1 §06's own failure examples). */
export class UnattributedPromotionDiffError extends Error {
  constructor(public readonly fields: readonly string[]) {
    super(
      `promotion diff touches field(s) outside the five unions, mail's sending identity, and ` +
        `limits/caps/expiresAt: ` +
        `${fields.join(', ')}. A difference in a name, a slug-derived path or a volume identity ` +
        `rebuilds the tenancy and must never pass unnoticed.`
    );
    this.name = 'UnattributedPromotionDiffError';
  }
}

/**
 * `JSON.stringify` equality is enough here: every `TenantDescriptor` field
 * is itself plain JSON-shaped data (branded strings, numbers, nested plain
 * objects, `null`) -- there is no `Date`, `Map`, class instance or cycle
 * anywhere in the schema for a stringify comparison to get wrong.
 */
function changedTopLevelFields(
  before: TenantDescriptor,
  after: TenantDescriptor
): Array<keyof TenantDescriptor> {
  const beforeKeys = Object.keys(before) as Array<keyof TenantDescriptor>;
  const afterKeys = Object.keys(after) as Array<keyof TenantDescriptor>;
  const keys = new Set<keyof TenantDescriptor>([...beforeKeys, ...afterKeys]);
  const changed: Array<keyof TenantDescriptor> = [];
  for (const key of keys) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      changed.push(key);
    }
  }
  return changed;
}

/**
 * The falsifying test's own assertion, factored out of `test/transform.test.ts`
 * so a real promotion caller can run the identical check against its own
 * before/after descriptors, not only a test fixture. Throws
 * `UnattributedPromotionDiffError`, naming every offending field, the first
 * time `after` differs from `before` anywhere `ATTRIBUTABLE_PROMOTION_FIELDS`
 * does not allow.
 */
export function assertAttributablePromotionDiff(
  before: TenantDescriptor,
  after: TenantDescriptor
): void {
  const changed = changedTopLevelFields(before, after);
  const unattributed = changed.filter((field) => !ATTRIBUTABLE_PROMOTION_FIELDS.has(field));
  if (unattributed.length > 0) {
    throw new UnattributedPromotionDiffError(unattributed);
  }
}

// Cast, not validated here: `render()`'s own `assertAllocationShape` and
// `validate()`'s `checkSiteUrlMatchesHostname` both re-check every
// interpolated field before it reaches an artefact, matching this
// package's own pattern of trusting a branded type only after a real
// validator has run (`brand.ts`'s doc comment) -- a caller that skips
// `validate()` after `transform()` gets a named refusal there, not here.
function promotedSiteUrl(sub: string, platformZone: string): AbsoluteUrl {
  return `https://${sub}.${platformZone}` as AbsoluteUrl;
}

/**
 * Promotes a demo descriptor to a paying tenant descriptor, placement held
 * fixed (`appHostIp`, `ports`, `uid`, `slug` carried over unchanged). See
 * transform.md#the-transform-function for the hostname re-point and what
 * this function does not build.
 */
export function transform(
  demo: TenantDescriptor,
  zones: Pick<ZoneConfig, 'platformZone'>,
  targets: PromotionTargets
): TenantDescriptor {
  if (demo.kind !== 'demo') {
    throw new FieldValidationError(
      'kind',
      `transform() promotes a demo descriptor; got kind "${demo.kind}".`
    );
  }
  if (demo.hostname.kind !== 'ours') {
    throw new FieldValidationError(
      'hostname',
      `a valid demo always carries hostname.kind "ours" -- got "${demo.hostname.kind}", which ` +
        `checkTierVariants() should already have rejected before this descriptor reached here.`
    );
  }
  if (!targets.mailIdentity || !targets.mailIdentity.domain || !targets.mailIdentity.dkimSelector) {
    throw new FieldValidationError(
      'mailIdentity',
      `transform() requires targets.mailIdentity (the promoted tenant's own signed sending ` +
        `domain and DKIM selector) to write the promoted descriptor's mail identity -- there is ` +
        `no tier-neutral default, the same reason backupEncryptionRecipient has none.`
    );
  }
  if (typeof targets.mailEnabled !== 'boolean') {
    throw new FieldValidationError(
      'mailEnabled',
      `transform() requires targets.mailEnabled (whether mail is enabled for the promoted ` +
        `tenant's own tier, LLD-6 §09) -- there is no tier-neutral default.`
    );
  }
  if (typeof targets.mailCeiling !== 'number' || typeof targets.mailEstateCeiling !== 'number') {
    throw new FieldValidationError(
      'mailCeiling',
      `transform() requires targets.mailCeiling and targets.mailEstateCeiling (the promoted ` +
        `tenant's own per-tenant and estate mail ceilings, LLD-6 §09) -- there is no ` +
        `tier-neutral default, and the demo's own ceiling is never a promoted tenant's.`
    );
  }

  const slug = demo.slug;
  const sqlIdentity = databaseAndUserName(slug);
  // A paying tenant refuses siteTitle. The title already lives in the site's
  // own database by promotion time, so nothing is lost by dropping it here.
  const { siteTitle: _siteTitle, ...demoWithoutTitle } = demo;

  return {
    ...demoWithoutTitle,
    kind: 'tenant',
    siteUrl: promotedSiteUrl(demo.hostname.sub, zones.platformZone),
    database: {
      kind: 'mysql',
      host: targets.databaseHost,
      port: targets.databasePort,
      name: sqlIdentity,
      user: sqlIdentity,
    },
    media: {
      kind: 's3',
      endpoint: targets.mediaEndpoint,
      region: targets.mediaRegion,
      bucket: mediaBucketName(slug),
      resize: targets.mediaResize,
      srcsets: targets.mediaSrcsets,
    },
    hostname: { kind: 'ours', sub: demo.hostname.sub, gated: false },
    gate: { kind: 'none' },
    backup: { kind: 'bucket-native', encryptionRecipient: targets.backupEncryptionRecipient },
    mail: {
      enabled: targets.mailEnabled,
      ceiling: targets.mailCeiling,
      estateCeiling: targets.mailEstateCeiling,
      identity: {
        kind: 'tenant',
        domain: targets.mailIdentity.domain,
        dkimSelector: targets.mailIdentity.dkimSelector,
      },
    },
    limits: targets.limits,
    expiresAt: null,
  };
}
