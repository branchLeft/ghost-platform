/**
 * The render core's descriptor package: the schema every reconciler renders
 * from, its invariants, and `render()`, the pure descriptor-to-seven-
 * artefacts step LLD-2 §03 calls "render". Its dependency closure still
 * contains no Pulumi module and no Node built-in; `test/dependency-closure.test.ts`
 * enforces both.
 */

export type {
  AbsoluteUrl,
  Brand,
  DigestPinnedRef,
  EmailAddress,
  Instant,
  Port,
  PrivateIpV4,
  SiteTitle,
  Slug,
  TenantUid,
} from './brand.js';
export {
  FieldValidationError,
  SITE_TITLE_MAX,
  validateAbsoluteUrl,
  validateDigestPinnedRef,
  validateEmailAddress,
  validateInstant,
  validatePort,
  validatePrivateIpV4,
  validateSiteTitle,
  validateSlug,
  validateTenantUid,
  TENANT_UID_MAX,
  TENANT_UID_MIN,
} from './brand.js';

export type {
  BackupSpec,
  BreakGlassSpec,
  BulkMailSpec,
  CodeInjectionSpec,
  DatabaseSpec,
  GateSpec,
  HostnameSpec,
  LimitsSpec,
  MailRoute,
  MailRouteSpec,
  MailSpec,
  MediaSpec,
  PortTriple,
  ResourceCaps,
  SafetySpec,
  SendingIdentitySpec,
  TenantDescriptor,
  TenantKind,
  TenantStackDescriptor,
  VerdictInboundSpec,
  VerdictSourceKind,
  TransportSpec,
} from './descriptor.js';

export type { InvariantId, ZoneConfig } from './validate.js';
export {
  CodeInjectionPreconditionError,
  CURRENT_SCHEMA_VERSION,
  InvariantViolationError,
  servedHostnameOf,
  TierMismatchError,
  UnknownDiscriminantError,
  UnknownSchemaVersionError,
  validate,
  validateOwnerEmailSecret,
  validateTenantStack,
} from './validate.js';
export type { ValidateOptions } from './validate.js';

export type { HashId, LeaseId, SlotLeaseRecord, SlotName } from './lease.js';
export {
  hashIdOf,
  leaseRecordFileName,
  MAX_LEASE_RECORD_BYTES,
  parseSlotLeaseRecord,
  validateHashId,
  validateLeaseId,
  validateSlotName,
} from './lease.js';

export type { Artefact, RenderOptions } from './render.js';
export {
  render,
  renderSecretsTemplate,
  imageEnvPath,
  renderEdgeSiteBlock,
  renderSettings,
  renderIdentity,
} from './render.js';
export type { EdgeGate, EdgeSiteBlock, PaymentsCsp, ScriptHash, ThemeCsp } from './edge.js';
export {
  validateScriptHash,
  validatePaymentOrigin,
  THEME_CSP_UNAVAILABLE,
  PAYMENTS_CSP_NONE,
} from './edge.js';
export type {
  GhostSettings,
  CodeInjectionSettings,
  FooterCreditSettings,
  FooterCreditSegment,
} from './settings.js';
export { CODE_INJECTION_EXPLAINER, FOOTER_CREDIT_SEGMENTS } from './settings.js';
export type { TenantIdentity } from './identity.js';

export {
  OWN_ORIGIN_WIDGETS,
  SECRET_ENV_KEYS,
  WIDGET_ASSET_PATH_PREFIX,
  tenantEnvironment,
} from './environment.js';
export type { WidgetSource } from './environment.js';
export {
  BULK_CREDENTIAL_REF_PATTERN,
  BULK_DOMAIN_PATTERN,
  credentialDomainOf,
  DEFAULT_MAIL_ROUTE,
  MAIL_ROUTES,
  MAX_BULK_DOMAIN_LENGTH,
  MAX_SWEEGO_ALLOWANCE,
  mailRouteOf,
  renderSendingAddress,
  sendingDomainOf,
} from './mail.js';
export { renderDrainList } from './drain.js';
export {
  MAIL_SPOOL_BASE_URL,
  MAIL_SPOOL_DATA_VOLUME,
  MAIL_SPOOL_DRAIN_ADDRESS,
  MAIL_SPOOL_DRAIN_BIND_ADDRESS,
  MAIL_SPOOL_DRAIN_BRIDGE,
  MAIL_SPOOL_DRAIN_GATEWAY,
  MAIL_SPOOL_DRAIN_NETWORK,
  MAIL_SPOOL_DRAIN_OUTCOMES_KEY,
  MAIL_SPOOL_DRAIN_OUTCOMES_VALUE,
  MAIL_SPOOL_DRAIN_SUBNET,
  MAIL_SPOOL_DRAIN_TOKEN_KEY,
  MAIL_SPOOL_HTTP_PORT,
  MAIL_SPOOL_SECRETS_PATH,
  MAIL_SPOOL_SERVICE,
  MAIL_SPOOL_SMTP_PORT,
  MAIL_SPOOL_STACK,
  MAIL_SPOOL_UID,
  TENANT_MAIL_SPOOL_STACK,
  assertSpoolPosture,
  mailSpoolDocument,
  mailSpoolNeedsDrainOutcomes,
  mailSpoolNetworkName,
  renderMailSpoolStack,
} from './spool.js';
export type { MailSpoolStackArgs } from './spool.js';
export { renderComposeStack, assertRuntimePosture, GHOST_CONTAINER_PORT } from './compose.js';
export type { Colour } from './compose.js';
export type { ComposeStackArgs, DemoDataMount } from './compose.js';
export {
  MAX_TENANT_SLUG_LENGTH,
  RESERVED_STACK_NAMES,
  TENANT_DB_PREFIX,
  TENANT_NAME_REGISTER,
  adaptersVolumeName,
  composeUnitName,
  contentVolumeName,
  databaseAndUserName,
  metricsVolumeName,
  verdictJournalVolumeName,
  verdictVolumeName,
  secretsEnvPath,
  sqlIdentifier,
  stackDirectory,
  stackName,
  validateDatabaseIdentity,
  validateSlugAvailability,
  validateTenantRecord,
} from './naming.js';
export type { RegisteredName, SlugClaimant, TenantRecord } from './naming.js';
export { DEFAULT_RSS_BUDGET_MIB, DEFAULT_UPLOAD_CEILING_MIB, uploadLimits } from './runtime.js';
export type { UploadLimits } from './runtime.js';
export {
  GATEWAY_FOLDER_PATTERN,
  MEDIA_BUCKET_PREFIX,
  bareHttpsOrigin,
  mediaBucketName,
  mediaPublicBaseUrl,
  validateMediaBucket,
  validateMediaFolder,
  validateMediaShard,
} from './media.js';

export type { PromotionTargets } from './transform.js';
export {
  ATTRIBUTABLE_PROMOTION_FIELDS,
  UnattributedPromotionDiffError,
  assertAttributablePromotionDiff,
  transform,
} from './transform.js';
export { intendedGhostVersion } from './version.js';
