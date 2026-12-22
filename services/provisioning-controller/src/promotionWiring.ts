/**
 * The promotion layer's real parts, put together (workspace#3613): the broker client, the ledger,
 * the spool, the demo bindings and the controller's own promotion record, behind the ports
 * `promotionHostPorts` takes, and the register guard. Opened only when the run configuration
 * switches the promotion on (`promotion.enabled`); with it off nothing here is built or read.
 *
 * Not built here, and supplied by the deployment (`PromotionTransports`): the tenant host's import
 * verbs and the demo host's `export-approved` over their pinned ssh connections.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { Env } from './commandHost.js';
import { createBrokerDrainClient } from './brokerDrainClient.js';
import {
  createBundlePipe,
  createDemoExportTransport,
  createTenantImportTransport,
} from './promotionTransports.js';
import {
  EXPORT_ENTRY_VERBS,
  IMPORT_ENTRY_VERBS,
  SSH_ENTRY_VERBS,
  SshEntryTransport,
  type SshEntryConfig,
} from './sshEntryTransport.js';
import type { HostPorts, StateStore } from './executePorts.js';
import { StatusClaims } from './tenantEntryHost.js';
import type { RegisterEntry, TenantRegisterReader } from './ports.js';
import { guardPromotionRegister } from './promotionRegister.js';
import type { PromotionConfig } from './promotionConfig.js';
import {
  promotionHostPorts,
  settleAll,
  type BundlePipe,
  type DemoExportTransport,
  type PromotionDeps,
  type TenantImportTransport,
} from './promotionHosts.js';
import { ImportRefusal, type PromotionRecord } from './promotionImport.js';
import {
  FileAttemptLedger,
  PromotionStoreError,
  promotionMarks,
  readDemoBindings,
} from './promotionStores.js';

/**
 * The real transports, from the run's own `sshEntry` (the tenant host) and the promotion's `demoSsh`:
 * the tenant host's import verbs, the demo host's export, and the bundle pipe between them.
 */
export function sshPromotionTransports(
  tenantSsh: SshEntryConfig,
  config: PromotionConfig,
  env: Env
): PromotionTransports {
  const tenant = new SshEntryTransport(tenantSsh, env, [...SSH_ENTRY_VERBS, ...IMPORT_ENTRY_VERBS]);
  const demo = new SshEntryTransport(config.demoSsh, env, EXPORT_ENTRY_VERBS);
  // Holds no answer: each `unitStateOf` call sends its own `status`.
  const claims = new StatusClaims(tenant);
  return {
    tenant: createTenantImportTransport(tenant),
    demo: createDemoExportTransport(demo),
    transfer: createBundlePipe(demo, tenant),
    // A site made for a move has only just had its first deploy: it runs on colour `a`.
    colourOf: async () => 'a',
    unitStateOf: async (slug) => (await claims.statusOf(slug)).unit,
  };
}

/** What the deployment supplies: the two transports, which colour a tenant's site is on, and the unit's state. */
export interface PromotionTransports {
  readonly tenant: TenantImportTransport;
  readonly demo: DemoExportTransport;
  readonly transfer: BundlePipe;
  colourOf(slug: string): Promise<'a' | 'b'>;
  unitStateOf(slug: string): Promise<string | null>;
}

/**
 * The promotion requests, as the promotion needs them. The deployment supplies this over a route the
 * controller already has to the portal (its database login); it is never the provisioning service's own
 * state file, which belongs to another account.
 */
export interface PromotionRequests {
  record(requestId: string): PromotionRecord | undefined;
  /** The id of the tenant's approved promotion (a finished one too, so a rerun finds it); more than one open is refused. */
  approvedFor(tenantId: string): string | undefined;
  /** The demo's current hostname. */
  demoAddress(demoId: string): string | undefined;
  /** The store's outcome word: `promoted` and `already-promoted` succeed. */
  markPromoted(requestId: string): string;
  isPromoted(requestId: string): boolean;
  /** Whether the demo id ever stood for a real demo. The store gives every tenant one, a direct sign-up's with no address and no expiry. Absent: yes. */
  hadDemo?(demoId: string): boolean;
  markFailed(requestId: string, step: string, reason: string): string;
}

/** The broker key: 32 raw bytes in a file only the controller can reach. */
function readBrokerKey(path: string): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new PromotionStoreError('promotion.brokerKeyFile cannot be opened');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) !== 0) {
      throw new PromotionStoreError(
        'promotion.brokerKeyFile is not a file only its owner can reach'
      );
    }
    const key = readFileSync(fd);
    if (key.length !== 32)
      throw new PromotionStoreError('promotion.brokerKeyFile is not 32 raw bytes');
    return key;
  } finally {
    closeSync(fd);
  }
}

export interface OpenedPromotion {
  /** The register reader with the promotion guard on it. */
  guard(register: TenantRegisterReader): TenantRegisterReader;
  /** The host ports with the promotion's steps served. */
  hosts(ports: HostPorts): HostPorts;
  /** Sends every reopen and failed mark still owed. Run before anything is planned, so nothing can refuse it. */
  settle(): Promise<void>;
  readonly deps: PromotionDeps;
}

export interface OpenPromotionOptions {
  /** The run's own history, which says which steps are recorded complete. */
  readonly state: StateStore;
  /** Where the requests are read and PROMOTED and failed are recorded. */
  readonly requests: PromotionRequests;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => Date;
  readonly newAttemptId?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly unavailableLimit?: number;
  /** Where an alert for the owner goes. Default: one line on standard error. */
  readonly alert?: (message: string) => Promise<void>;
}

/** Opens every part, refusing by name any that is not usable. */
export function openPromotion(
  config: PromotionConfig,
  transports: PromotionTransports,
  options: OpenPromotionOptions
): OpenedPromotion {
  // Only a request that names a demo (one with a hostname now) is a move. Every other approved request
  // is a direct sign-up and runs exactly as without the promotion.
  const requests: PromotionRequests = {
    ...options.requests,
    record: (id) => options.requests.record(id),
    approvedFor: (tenantId) => {
      const id = options.requests.approvedFor(tenantId);
      if (id === undefined) return undefined;
      // A request is a move if it names a demo, whether or not the demo has a hostname now; a move whose
      // facts are missing refuses by name and is never taken for a direct sign-up.
      const record = options.requests.record(id);
      if (record === undefined) throw new ImportRefusal('no-promotion-record');
      const named = typeof record.demo_id === 'string' && record.demo_id !== '';
      return named && (options.requests.hadDemo?.(record.demo_id) ?? true) ? id : undefined;
    },
    demoAddress: (demoId) => options.requests.demoAddress(demoId),
    markPromoted: (id) => options.requests.markPromoted(id),
    isPromoted: (id) => options.requests.isPromoted(id),
    ...(options.requests.hadDemo !== undefined && {
      hadDemo: (demoId: string) => (options.requests.hadDemo as (d: string) => boolean)(demoId),
    }),
    markFailed: (id, step, reason) => options.requests.markFailed(id, step, reason),
  };
  const now = options.now ?? ((): Date => new Date());
  const bindings = readDemoBindings(config.bindingsFile);
  const drain = createBrokerDrainClient({
    baseUrl: config.brokerUrl,
    privateKeyRaw: readBrokerKey(config.brokerKeyFile),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
  });
  const hostnameOf = (demoId: string): string => {
    const hostname = requests.demoAddress(demoId);
    if (hostname === undefined) throw new ImportRefusal('no-demo-hostname');
    return hostname;
  };
  const deps: PromotionDeps = {
    source: {
      record: async (promotionId) => requests.record(promotionId),
      demoBindingOf: async (demoId) => {
        const slots = bindings.get(demoId);
        if (slots === undefined) throw new ImportRefusal('no-demo-binding');
        return { ...slots, hostname: hostnameOf(demoId) };
      },
      demoOriginOf: async (demoId) => `https://${hostnameOf(demoId)}`,
    },
    ledger: new FileAttemptLedger(config.promotionDir),
    transfer: transports.transfer,
    marks: promotionMarks(requests),
    tenant: transports.tenant,
    demo: transports.demo,
    drain,
    steps: {
      isComplete: async (key) =>
        (await options.state.readAll()).some(
          (record) =>
            (record.event === 'complete' || record.event === 'not-applicable') && record.key === key
        ),
    },
    colourOf: transports.colourOf,
    unitStateOf: transports.unitStateOf,
    now,
    ...(options.newAttemptId !== undefined && { newAttemptId: options.newAttemptId }),
    alert:
      options.alert ?? (async (message: string) => void process.stderr.write(`ALERT ${message}\n`)),
    ...(options.sleep !== undefined && { sleep: options.sleep }),
    ...(options.unavailableLimit !== undefined && { unavailableLimit: options.unavailableLimit }),
  };
  return {
    deps,
    guard: (register) =>
      guardPromotionRegister(register, {
        approvedFor: async (tenantId) => requests.approvedFor(tenantId),
      }),
    hosts: (ports) => promotionHostPorts(ports, deps),
    settle: () => settleAll(deps),
  };
}

export type { RegisterEntry };
