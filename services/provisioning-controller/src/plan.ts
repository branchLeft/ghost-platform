import { createHash } from 'node:crypto';
import type { ApprovalScope, RegisterEntry } from './ports.js';
import { SITES_DOMAIN } from './sitesDomain.js';

/** Where a step is carried out; each is a narrow entry point, never a shell. */
export const ENTRY_POINTS = [
  'controller',
  'db-host',
  'app-host',
  'storage-gateway',
  'edge',
  'dns',
  'demo-host',
] as const;
export type EntryPoint = (typeof ENTRY_POINTS)[number];

/** The steps a direct sign-up runs, in order: main's plan. */
export const STEP_IDS = [
  'confirm-register-assignment',
  'create-database',
  'mint-media-credential',
  'render-host-secrets',
  'render-compose-file',
  'register-host-keys',
  'create-app-host-slot',
  'publish-mail-dns',
  'first-deploy',
  'create-owner-account',
  'publish-hostnames',
  'enrol-backups',
] as const;

/**
 * The steps that exist only in a promoted site's plan, in order. The first dump is
 * not one of them: `enrol-backups` takes it for every site. The demo's name and slot are reset by the
 * portal's lifecycle process after it reads PROMOTED, not by this controller.
 */
export const PROMOTION_ONLY_STEP_IDS = [
  'check-promotion',
  'import-key',
  'drain-demo',
  'export-demo',
  'import-promotion',
  'confirm-import-status',
  'release-mail',
  'record-promoted',
] as const;

export type OnboardingStepId = (typeof STEP_IDS)[number] | (typeof PROMOTION_ONLY_STEP_IDS)[number];

/**
 * A tenant's departure, in the order it runs. The order is the reverse of onboarding with the
 * irreversible steps last: nothing is withdrawn before the owner's final export is taken, no
 * database is dropped while a slot may still use it, and the backup identity (whose destruction
 * cannot be undone) goes only after the media and the database are gone.
 */
export const DEPARTURE_STEP_IDS = [
  'take-final-export',
  'withdraw-hostnames',
  'remove-app-host-slot',
  'withdraw-mail-dns',
  'revoke-media-credential',
  'erase-media',
  'purge-media-cache',
  'drop-database',
  'erase-backup-identity',
  'close-portal-organisation',
] as const;
export type DepartureStepId = (typeof DEPARTURE_STEP_IDS)[number];

export type StepId = OnboardingStepId | DepartureStepId;

/**
 * Why a step has nothing to do for this tenant. Each is a fact the register states: an empty
 * hostname list, mail off, every name on our sites zone (which shares one mail key), s3 media,
 * backups off. A step with one of these is recorded complete as not applicable, never run and
 * never failed for want of a program.
 */
export const NOT_APPLICABLE_REASONS = [
  'no-hostnames',
  'mail-off',
  'shared-mail-key',
  's3-media',
  'backups-off',
] as const;
export type NotApplicableReason = (typeof NOT_APPLICABLE_REASONS)[number];

/**
 * The names of the secrets the controller fills with marked placeholder values for an s3 media
 * tenant (the bucket key pair, as the secrets template names them). Names only: the values are
 * made by `GeneratedTenantEntryInputs`, the one generator, when the secrets are rendered.
 */
export const MEDIA_PLACEHOLDER_NAMES = [
  'GHOST_S3_ACCESS_KEY_ID',
  'GHOST_S3_SECRET_ACCESS_KEY',
] as const;

/** Every input is a register-derived value or a name of a secret; no secret value is ever carried. */
export type StepInputs = Readonly<Record<string, string | number | readonly string[]>>;

export interface PlannedStep {
  /** Stable across re-approval and across restarts: the key part 2 records state under. */
  readonly key: string;
  readonly id: StepId;
  readonly order: number;
  readonly entryPoint: EntryPoint;
  readonly scope: ApprovalScope;
  readonly dependsOn: readonly StepId[];
  readonly inputs: StepInputs;
  /**
   * Set when the register makes the step not apply. The reason is also one of the `inputs`, so the
   * digest changes when a step turns applicable or not and a recorded step is never re-planned
   * quietly.
   */
  readonly notApplicable?: NotApplicableReason;
  /** Hash of the inputs: a recorded step whose digest differs was planned from a changed register. */
  readonly inputDigest: string;
  /**
   * The digest this step had while its inputs still carried the host's port and uid, worked out
   * from the numbers the register still holds for the earlier run (`RegisterEntry.legacyPlacement`).
   * Present only for a step that carried them and only when the register holds them. The executor
   * takes a step recorded complete under this digest as complete under `inputDigest`: it is the
   * same step with the same inputs, taken before the host's numbers left the plan. It never
   * accepts a digest of other inputs, so a register changed since the run still stops it.
   */
  readonly priorDigest?: string;
}

/** What a plan is, onboarding or departure: the approval, the tenant it names, the ordered steps. */
export interface TenantPlan {
  readonly approvalId: string;
  readonly tenantId: string;
  /** The tenant's slug as the register holds it, carried onto every run-state record. Absent when none. */
  readonly tenantSlug?: string;
  readonly steps: readonly PlannedStep[];
}
export type OnboardingPlan = TenantPlan;
export type DeparturePlan = TenantPlan;

export interface StepSpec {
  readonly id: StepId;
  readonly entryPoint: EntryPoint;
  readonly scope: ApprovalScope;
  readonly dependsOn: readonly StepId[];
  readonly inputs: (e: RegisterEntry) => StepInputs;
  /** The register fact that makes this step not apply, or undefined when it does. */
  readonly notApplicable?: (e: RegisterEntry) => NotApplicableReason | undefined;
  /** Secret names filled with placeholders when the step is not applicable, named in its inputs. */
  readonly placeholders?: readonly string[];
  /**
   * Inputs the request carries and the digest leaves out, as a move's `approval_id` is. For a value
   * a host needs to act on that is not part of the step's identity: a run recorded without it keeps
   * its digest.
   */
  readonly sent?: (e: RegisterEntry) => StepInputs;
  /**
   * The host numbers this step's inputs carried before they left the plan. Only for a step that
   * had them; it exists so a run recorded then is still recognised, and changes no input.
   */
  readonly formerly?: readonly ('port' | 'uid')[];
  /**
   * Only for a promotion: the step is not in a direct sign-up's plan at all, so that plan, its
   * requests and its order are exactly the plan without the promotion.
   */
  readonly promotionOnly?: true;
  /** Only for a promotion: extra dependencies that a direct sign-up's plan does not have. */
  readonly promotionDependsOn?: readonly StepId[];
}

export const noHostnames = (e: RegisterEntry): NotApplicableReason | undefined =>
  e.hostnames.length === 0 ? 'no-hostnames' : undefined;

const ZONE_SUFFIX = `.${SITES_DOMAIN}`;
/** One label with no dot, directly under the sites zone. Lower case only, as the register holds it. */
const isOwnSiteName = (name: string): boolean => {
  if (name !== name.toLowerCase() || !name.endsWith(ZONE_SUFFIX)) return false;
  const label = name.slice(0, -ZONE_SUFFIX.length);
  return label !== '' && !label.includes('.');
};

/**
 * Every name is one label directly under our sites zone. Such a tenant shares the one signing key
 * the owner set for that zone, so it has no mail records of its own. Any other name keeps the step.
 */
export const sharedMailKey = (e: RegisterEntry): NotApplicableReason | undefined =>
  e.hostnames.length > 0 && e.hostnames.every(isOwnSiteName) ? 'shared-mail-key' : undefined;

/**
 * Why the mail DNS steps (publish and withdraw) do not apply, shared by both plans. The order is
 * fixed: no hostnames, then mail off, then the shared key. A recorded digest depends on it.
 */
export const mailDnsNotApplicable = (e: RegisterEntry): NotApplicableReason | undefined =>
  noHostnames(e) ?? (e.mail === false ? 'mail-off' : undefined) ?? sharedMailKey(e);
export const s3Media = (e: RegisterEntry): NotApplicableReason | undefined =>
  e.mediaMode === 's3' ? 's3-media' : undefined;
/** The promotion's id, carried by the steps that import it; absent for a direct sign-up. */
export const promotionOf = (e: RegisterEntry): StepInputs =>
  e.promotionId === undefined ? {} : { promotion_id: e.promotionId };

/**
 * The slot's name and nothing else. The host owns the slot's port and uid: it allocates them under
 * its own lock when it claims the slot, so neither is known when a new tenant is planned, and
 * recording the host's number afterwards must never change a digest.
 */
export const slotOf = (e: RegisterEntry): StepInputs => ({ slot: e.appHostSlot });

/** The numbers a step's inputs carried before the host's claim replaced them. */
export const PORT_AND_UID = ['port', 'uid'] as const;
export const PORT_ONLY = ['port'] as const;

/** The order is the dependency order; page 21 of the design lists the steps. */
const SPECS: readonly StepSpec[] = [
  {
    // Everything that can refuse a promotion on the request alone, before anything is deployed or
    // closed: the stored approval, its consent, its identifiers, and a first backup (a promotion
    // with backups off is refused here, never published with no first dump).
    id: 'check-promotion',
    entryPoint: 'controller',
    scope: 'setup',
    dependsOn: [],
    inputs: (e) => ({
      ...slotOf(e),
      ...promotionOf(e),
      backups: e.backups === false ? 'off' : 'on',
    }),
    promotionOnly: true,
  },
  {
    id: 'confirm-register-assignment',
    entryPoint: 'controller',
    scope: 'setup',
    dependsOn: [],
    promotionDependsOn: ['check-promotion'],
    inputs: (e) => ({ ...slotOf(e), bucket: e.mediaBucket, folder: e.mediaFolder }),
    formerly: PORT_AND_UID,
  },
  {
    id: 'create-database',
    entryPoint: 'db-host',
    scope: 'setup',
    dependsOn: ['confirm-register-assignment'],
    inputs: (e) => ({ slot: e.appHostSlot, deliverSecretTo: `app-host:${e.appHostSlot}` }),
  },
  {
    id: 'mint-media-credential',
    entryPoint: 'storage-gateway',
    scope: 'setup',
    dependsOn: ['confirm-register-assignment'],
    inputs: (e) => ({ bucket: e.mediaBucket, prefix: e.mediaFolder }),
    // The app host's status is asked by slot before a key is disabled. Sent, never digested.
    sent: slotOf,
    notApplicable: s3Media,
    placeholders: MEDIA_PLACEHOLDER_NAMES,
  },
  {
    id: 'render-host-secrets',
    entryPoint: 'app-host',
    scope: 'setup',
    dependsOn: ['create-database', 'mint-media-credential'],
    inputs: slotOf,
    formerly: PORT_AND_UID,
  },
  {
    // The tenant's compose file and first image pin reach the host only through the host's
    // `stack` entry point, which refuses a stack its judge refuses. It comes after the secrets
    // file, which the judge reads, and before the unit is enabled and the slot is created.
    id: 'render-compose-file',
    entryPoint: 'app-host',
    scope: 'setup',
    dependsOn: ['render-host-secrets'],
    // A promotion's site carries its id here: the host writes its awaiting-import record before the stack.
    inputs: (e) => ({ ...slotOf(e), ...promotionOf(e) }),
    formerly: PORT_AND_UID,
  },
  {
    id: 'register-host-keys',
    entryPoint: 'controller',
    scope: 'setup',
    dependsOn: ['confirm-register-assignment'],
    inputs: (e) => ({ slot: e.appHostSlot }),
  },
  {
    id: 'create-app-host-slot',
    entryPoint: 'app-host',
    scope: 'setup',
    dependsOn: ['render-compose-file', 'register-host-keys'],
    inputs: slotOf,
    formerly: PORT_AND_UID,
  },
  {
    id: 'publish-mail-dns',
    entryPoint: 'dns',
    scope: 'web-address',
    dependsOn: ['create-app-host-slot'],
    inputs: (e) => ({ hostnames: e.hostnames }),
    notApplicable: mailDnsNotApplicable,
  },
  {
    id: 'first-deploy',
    entryPoint: 'app-host',
    scope: 'first-deploy',
    dependsOn: ['create-app-host-slot', 'publish-mail-dns'],
    // The image comes from the register and nowhere else; the adapter refuses a deploy with none.
    inputs: (e) => ({
      ...slotOf(e),
      ...(e.imageDigest !== undefined && { imageDigest: e.imageDigest }),
      ...promotionOf(e),
    }),
    formerly: PORT_AND_UID,
  },
  {
    id: 'create-owner-account',
    entryPoint: 'app-host',
    scope: 'first-deploy',
    dependsOn: ['first-deploy'],
    inputs: (e) => ({ slot: e.appHostSlot, secretName: `OWNER_SETUP_${e.appHostSlot}` }),
  },
  {
    // The one-time key for this attempt's import. The host prints slug, promotion and key; the
    // adapter refuses a reply that names another slug or promotion.
    id: 'import-key',
    entryPoint: 'app-host',
    scope: 'first-deploy',
    dependsOn: ['create-owner-account'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    // The approval document is built from the approved promotion's row in the adapter, never here;
    // the demo host receives it and returns the encrypted bundle.
    id: 'drain-demo',
    entryPoint: 'demo-host',
    scope: 'first-deploy',
    dependsOn: ['import-key'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    // The demo host refuses to export a demo that is not drained; the drain stays until the
    // promotion ends.
    id: 'export-demo',
    entryPoint: 'demo-host',
    scope: 'first-deploy',
    dependsOn: ['drain-demo'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    id: 'import-promotion',
    entryPoint: 'app-host',
    scope: 'first-deploy',
    dependsOn: ['export-demo'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    // Publication waits for this: the tenant host's answer must be `passed` for a promotion, or
    // `no record` for a direct sign-up. It applies to both, so a direct sign-up is still checked.
    id: 'confirm-import-status',
    entryPoint: 'app-host',
    scope: 'first-deploy',
    dependsOn: ['import-promotion'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    // A move's mail is held by the stub transport its first stack carries. This restack turns it to
    // SMTP once the import passed and the first dump is taken, and before the site is published, so
    // no visitor meets a site that silently discards a sign-in email.
    id: 'release-mail',
    entryPoint: 'app-host',
    scope: 'first-deploy',
    dependsOn: ['confirm-import-status', 'enrol-backups'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    // The edge is what makes the site reachable, and a Ghost with no owner is
    // claimed by whoever reaches its setup route first. So this waits for the
    // owner account itself, not only for the deploy: nothing may publish a
    // hostname until `create-owner-account` is recorded complete.
    id: 'publish-hostnames',
    entryPoint: 'edge',
    scope: 'web-address',
    dependsOn: ['create-app-host-slot', 'create-owner-account'],
    // A promotion publishes only after its import passed and its first dump (`enrol-backups`) is taken.
    promotionDependsOn: ['confirm-import-status', 'enrol-backups', 'release-mail'],
    inputs: (e) => ({ hostnames: e.hostnames, slot: e.appHostSlot, ...promotionOf(e) }),
    notApplicable: noHostnames,
    formerly: PORT_ONLY,
  },
  {
    // The record says PROMOTED only after the dump and the publication.
    id: 'record-promoted',
    entryPoint: 'controller',
    scope: 'first-deploy',
    dependsOn: ['publish-hostnames'],
    inputs: (e) => ({ slot: e.appHostSlot, ...promotionOf(e) }),
    promotionOnly: true,
  },
  {
    id: 'enrol-backups',
    entryPoint: 'controller',
    scope: 'first-deploy',
    dependsOn: ['first-deploy'],
    // A promotion's first dump is of the imported site: it waits for the import status check.
    promotionDependsOn: ['confirm-import-status'],
    // The key is the slot's name, which names the database the db host makes. Only a tenant whose
    // publication name differs from its slot changes: such a tenant could never match its database,
    // so no finished run was ever recorded under the old key.
    inputs: (e) => ({
      slot: e.appHostSlot,
      escrowName: `BACKUP_IDENTITY_${e.appHostSlot}`,
      ...promotionOf(e),
      ...(e.slug !== undefined && { tenantSlug: e.appHostSlot }),
    }),
    // The media pair goes on the request but stays out of the digest: a run recorded before the
    // pair existed is still recognised as complete, so no finished tenant is enrolled again.
    sent: (e) => ({
      ...(e.mediaBucket !== '' && { bucket: e.mediaBucket }),
      ...(e.mediaFolder !== '' && { folder: e.mediaFolder }),
    }),
    notApplicable: (e) => (e.backups === false ? 'backups-off' : undefined),
  },
];

export const digestOf = (inputs: StepInputs): string => {
  const sorted = Object.keys(inputs)
    .sort()
    .map((k) => [k, inputs[k]]);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
};

export function buildSteps(entry: RegisterEntry, approvalId?: string): PlannedStep[] {
  return buildFromSpecs(entry, SPECS, approvalId);
}

/** The one place a step's key, order, reason and digest are made, for any list of specs. */
export function buildFromSpecs(
  entry: RegisterEntry,
  all: readonly StepSpec[],
  approvalId?: string
): PlannedStep[] {
  // A direct sign-up has no promotion: its steps are the others, with their dependencies on the
  // promotion's steps dropped, so its plan, requests and order are the plan without the promotion.
  const promoted = entry.promotionId !== undefined;
  const specs = all.filter((spec) => spec.promotionOnly !== true || promoted);
  const present = new Set<StepId>(specs.map((spec) => spec.id));
  return specs.map((spec, index) => {
    const reason = spec.notApplicable?.(entry);
    const inputs: StepInputs = {
      ...spec.inputs(entry),
      ...(reason !== undefined && { notApplicable: reason }),
      ...(reason !== undefined &&
        spec.placeholders !== undefined && { placeholders: spec.placeholders }),
    };
    const prior = priorInputs(entry, spec, inputs);
    // A move's steps carry the approval the run is under, so a step can check it is still the live one. It is
    // sent with the request and left out of the digest: a fresh approval must be able to run the steps an older one completed.
    // A `sent` value is carried the same way and is not digested either.
    const sent = spec.sent?.(entry) ?? {};
    const carried: StepInputs =
      promoted && approvalId !== undefined
        ? { ...inputs, ...sent, approval_id: approvalId }
        : { ...inputs, ...sent };
    return {
      key: `${entry.tenantId}/${spec.id}`,
      id: spec.id,
      order: index + 1,
      entryPoint: spec.entryPoint,
      scope: spec.scope,
      dependsOn: [
        ...spec.dependsOn,
        ...(promoted && spec.promotionDependsOn !== undefined ? spec.promotionDependsOn : []),
      ].filter((dep) => present.has(dep)),
      inputs: carried,
      ...(reason !== undefined && { notApplicable: reason }),
      inputDigest: digestOf(inputs),
      ...(prior !== undefined && { priorDigest: digestOf(prior) }),
    };
  });
}

/** The inputs this step had before the host's numbers left the plan, when the register still holds them. */
function priorInputs(
  entry: RegisterEntry,
  spec: StepSpec,
  inputs: StepInputs
): StepInputs | undefined {
  const { formerly } = spec;
  const held = entry.legacyPlacement;
  if (formerly === undefined || held === undefined) return undefined;
  return {
    ...inputs,
    ...(formerly.includes('port') && { port: held.port }),
    ...(formerly.includes('uid') && { uid: held.uid }),
  };
}
