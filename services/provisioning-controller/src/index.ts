export { planOnboarding } from './planOnboarding.js';
export { executeOnboarding } from './executeOnboarding.js';
export { planDeparture } from './planDeparture.js';
export { executeDeparture } from './executeDeparture.js';
export { RESIDUAL_WINDOW_RECORD } from './departurePlan.js';
export { FileStateStore } from './fileStateStore.js';
export {
  DEPARTURE_STEP_IDS,
  ENTRY_POINTS,
  MEDIA_PLACEHOLDER_NAMES,
  NOT_APPLICABLE_REASONS,
  STEP_IDS,
  digestOf,
} from './plan.js';
export { runCli, EXIT } from './main.js';
export type { CliIo } from './main.js';
export { commandHostPorts, HOST_EXIT_PERMANENT } from './commandHost.js';
export { ENTRY_EXIT, ENTRY_VERBS, StatusClaims, TenantEntryHost } from './tenantEntryHost.js';
export {
  MAX_REPORT_TENANTS,
  PLACEMENT_REPORT_FILE,
  PLACEMENT_REPORT_VERSION,
  buildPlacementReport,
  reportText,
  writePlacementReport,
} from './placementReport.js';
export type {
  PlacementEntry,
  PlacementReport,
  PlacementReportInputs,
  PlacementReportResult,
} from './placementReport.js';
export type {
  EntryClaim,
  EntryReply,
  EntryTransport,
  EntryVerb,
  EnvironmentValue,
  OwnerParameters,
  StackParameters,
  StackSize,
  TenantEntryHostOptions,
  TenantEntryInputs,
} from './tenantEntryHost.js';
export type { CommandSpec, Env } from './commandHost.js';
export {
  composeAppHostClaims,
  composeHostPorts,
  SshEntryStartupError,
} from './composeHostPorts.js';
export { FileTenantEntryInputs, MAX_INPUT_BYTES } from './fileTenantEntryInputs.js';
export type { TenantEntryFiles } from './fileTenantEntryInputs.js';
export { FileOwnerAddresses } from './ownerAddresses.js';
export type { OwnerAddresses } from './ownerAddresses.js';
export type { HostComposition } from './composeHostPorts.js';
export {
  EDGE_ENTRY_VERBS,
  EDGE_EXIT,
  EdgeEntryHost,
  edgeDescriptorOf,
  isPlatformZone,
  isPrivateIpv4,
} from './edgeEntryHost.js';
export type {
  AppHostClaims,
  EdgeColour,
  EdgeDescriptor,
  EdgeEntryHostOptions,
  EdgeEntryTransport,
  EdgeVerb,
} from './edgeEntryHost.js';
export { FileEdgeHostnames } from './edgeHostnames.js';
export type { HoldResult, PublishedHostnames } from './edgeHostnames.js';
export { DB_ENTRY_VERBS, SshEntryTransport, hopConfigProblems } from './sshEntryTransport.js';
export { DB_EXIT, DbEntryHost, databaseNameOf } from './dbEntryHost.js';
export type { DbEntryHostOptions, DbEntryTransport } from './dbEntryHost.js';
export { DB_PASSWORD_SHAPE, FileDatabaseHandOver } from './dbHandOver.js';
export type { DatabaseHandOver } from './dbHandOver.js';
export {
  DATABASE_PASSWORD_KEY,
  GeneratedTenantEntryInputs,
  LITERAL_KEYS,
  isPlaceholder,
  PLACEHOLDER_KEYS,
  PLACEHOLDER_PREFIX,
  systemRandom,
  templateKeys,
} from './generatedSecrets.js';
export type { SshEndpoint, SshEntryConfig } from './sshEntryTransport.js';
export { FileSlotKeys, generateOpenSshPair } from './slotKeys.js';
export {
  ATTESTATIONS_PREFIX,
  AwsCliProofStore,
  HostProofRefusedError,
  MAX_PROOF_REQUEST_BYTES,
  ProofRefusedError,
  proofRequestBody,
  readOfflineProof,
} from './offlineProof.js';
export type { OfflineProof, ProofObjectStore, ProofReason } from './offlineProof.js';
export type { OpenSshPair, SlotKeys } from './slotKeys.js';
export {
  SlotDeployHost,
  TENANT_IMAGE,
  DEPLOY_ACCOUNT,
  hostImageOf,
  prefetchTenantImage,
} from './slotDeployHost.js';
export type { DeployTransport, HostImage } from './slotDeployHost.js';
export { ControllerHost } from './controllerHost.js';
export { ConfirmRegisterHost } from './confirmRegisterHost.js';
export { RegisterTenantEntryInputs } from './registerTenantEntryInputs.js';
export { parseRunConfig, RunConfigError } from './runConfig.js';
export type { CustomerStack, RunConfig } from './runConfig.js';
export { FileApprovalLedger, FileRegisterReader } from './fileReaders.js';
export {
  CONTROLLER_ROLE,
  DbApprovalLedger,
  countReadableApprovals,
  DbRegisterReader,
  PortalDatabaseError,
  PortalDbReader,
  slotNameOf,
} from './dbReaders.js';
export type { SqlPool, SqlResult, SqlSession } from './dbReaders.js';
export { openPortalPool, parseDatabaseConfig } from './dbConfig.js';
export type { DatabaseConfig, DatabaseTls, OpenedPool } from './dbConfig.js';
export { readTrustedJson, readTrustedText, TrustedFileError } from './trustedFile.js';
export type {
  EntryPoint,
  NotApplicableReason,
  DeparturePlan,
  DepartureStepId,
  OnboardingPlan,
  OnboardingStepId,
  TenantPlan,
  PlannedStep,
  StepId,
  StepInputs,
} from './plan.js';
export { APPROVAL_SCOPES, DEPARTURE_SCOPES, MEDIA_MODES } from './ports.js';
export type {
  ApprovalLedger,
  ApprovalScope,
  PlanPorts,
  RecordedApproval,
  MediaMode,
  RegisterEntry,
  TenantRegisterReader,
} from './ports.js';
export type {
  Clock,
  ConsoleReporter,
  ExecutePorts,
  HostEntryPoint,
  HostPorts,
  ProgressEvent,
  ProgressType,
  RetryPolicy,
  RunOptions,
  RunResult,
  StateEvent,
  StateRecord,
  StateStore,
  StepRequest,
  StopReason,
} from './executePorts.js';
export {
  ApprovalRequiredError,
  ApprovalScopeError,
  InvalidRunOptionsError,
  PermanentStepError,
  StepPendingError,
  PlanOrderError,
  RegisterEntryInvalidError,
  RegisterEntryMissingError,
  StateCorruptError,
  StateFileUnsafeError,
  StateStoreUnreadableError,
  StateStoreWriteError,
} from './errors.js';

export {
  APP_DEPART_EXIT,
  APP_DEPART_VERBS,
  AppHostDepartEntry,
  DB_DEPART_EXIT,
  DB_DEPART_VERBS,
  DbHostDepartEntry,
  departDatabaseNameOf,
} from './departEntryHost.js';
export type { DepartTransport } from './departEntryHost.js';
