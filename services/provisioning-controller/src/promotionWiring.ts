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
import { createBrokerDrainClient } from './brokerDrainClient.js';
import type { HostPorts, StateStore } from './executePorts.js';
import type { RegisterEntry, TenantRegisterReader } from './ports.js';
import { guardPromotionRegister } from './promotionRegister.js';
import type { PromotionConfig } from './promotionConfig.js';
import {
  promotionHostPorts,
  type DemoExportTransport,
  type PromotionDeps,
  type TenantImportTransport,
} from './promotionHosts.js';
import { ImportRefusal, type PromotionRecord, type StoredConsent } from './promotionImport.js';
import {
  FileAttemptLedger,
  FileBundleSpool,
  PromotionStoreError,
  promotionMarks,
  readDemoBindings,
} from './promotionStores.js';
import { ProvisioningStore } from './service/store.js';
import { readState, writeApprovals, writeState } from './service/stateFile.js';

/** What the deployment supplies: the two transports and which colour a tenant's site is on. */
export interface PromotionTransports {
  readonly tenant: TenantImportTransport;
  readonly demo: DemoExportTransport;
  colourOf(slug: string): Promise<'a' | 'b'>;
}

/** The controller's own promotion requests, as the promotion needs them. */
export interface PromotionRequests {
  record(requestId: string): PromotionRecord | undefined;
  /** The id of the tenant's approved promotion (a finished one too, so a rerun finds it); more than one open is refused. */
  approvedFor(tenantId: string): string | undefined;
  /** The demo's current hostname. */
  demoAddress(demoId: string): string | undefined;
  /** The store's outcome word: `promoted` and `already-promoted` succeed. */
  markPromoted(requestId: string): string;
  isPromoted(requestId: string): boolean;
  markFailed(requestId: string, step: string, reason: string): string;
}

/**
 * The service's own state file, opened for the run: its requests are re-read before each use, and
 * PROMOTED is written back to the same file (the service takes the mark in before its next write).
 * Consent is read from the request when it carries one (ghost-platform#1531); until then none is
 * there and every approval is refused for it.
 */
export function storeRequests(stateDir: string, existing?: ProvisioningStore): PromotionRequests {
  const store: ProvisioningStore =
    existing ??
    new ProvisioningStore({
      settleOnApprove: false,
      refresh: () => {
        const saved = readState(stateDir);
        if (saved !== undefined) store.restore(saved);
      },
      onChange: (state) => {
        writeState(stateDir, state);
        try {
          writeApprovals(stateDir, state);
        } catch {
          // The ledger is derived from the state; the next write makes it right.
        }
      },
    });
  if (existing === undefined) {
    const saved = readState(stateDir);
    if (saved !== undefined) store.restore(saved);
  }
  return {
    record(requestId) {
      const request = store.getRequest(requestId);
      if (request === undefined) return undefined;
      const consent = (request as { consent?: StoredConsent | null }).consent;
      return {
        request_id: request.request_id,
        tenant_id: request.tenant_id,
        demo_id: request.demo_id,
        state: request.state,
        approval:
          request.approval === null
            ? null
            : { approval_id: request.approval.approval_id, approved_at: request.approval.approved_at },
        ...(consent !== undefined && { consent }),
      };
    },
    approvedFor(tenantId) {
      const approved = store
        .listRequests('approved')
        .filter((request) => request.tenant_id === tenantId);
      const open = approved.filter((request) => !store.isPromoted(request.request_id));
      if (open.length > 1) throw new ImportRefusal('promotion-ambiguous');
      if (open[0] !== undefined) return open[0].request_id;
      // Every approval is promoted: the rerun finds its finished promotion, and does nothing.
      return approved.length === 1 ? approved[0]?.request_id : undefined;
    },
    demoAddress(demoId) {
      for (const request of store.listRequests(undefined)) {
        if (request.demo_id !== demoId) continue;
        const demo = store.getDemo(request.tenant_id);
        return demo?.demo_id === demoId ? (demo.address ?? undefined) : undefined;
      }
      return undefined;
    },
    markPromoted: (requestId) => store.markPromoted(requestId).kind,
    isPromoted: (requestId) => store.isPromoted(requestId),
    markFailed: (requestId, step, reason) => store.markFailed(requestId, step, reason).kind,
  };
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
      throw new PromotionStoreError('promotion.brokerKeyFile is not a file only its owner can reach');
    }
    const key = readFileSync(fd);
    if (key.length !== 32) throw new PromotionStoreError('promotion.brokerKeyFile is not 32 raw bytes');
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
  readonly deps: PromotionDeps;
}

export interface OpenPromotionOptions {
  /** The run's own history, which says which steps are recorded complete. */
  readonly state: StateStore;
  /** For a test: the requests, in place of the service's state file. */
  readonly requests?: PromotionRequests;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => Date;
  readonly newAttemptId?: () => string;
}

/** Opens every part, refusing by name any that is not usable. */
export function openPromotion(
  config: PromotionConfig,
  transports: PromotionTransports,
  options: OpenPromotionOptions
): OpenedPromotion {
  const requests = options.requests ?? storeRequests(config.stateDir);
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
    spool: new FileBundleSpool(config.promotionDir),
    marks: promotionMarks(requests),
    tenant: transports.tenant,
    demo: transports.demo,
    drain,
    steps: {
      isComplete: async (key) =>
        (await options.state.readAll()).some(
          (record) => (record.event === 'complete' || record.event === 'not-applicable') && record.key === key
        ),
    },
    colourOf: transports.colourOf,
    now,
    ...(options.newAttemptId !== undefined && { newAttemptId: options.newAttemptId }),
  };
  return {
    deps,
    guard: (register) =>
      guardPromotionRegister(register, { approvedFor: async (tenantId) => requests.approvedFor(tenantId) }),
    hosts: (ports) => promotionHostPorts(ports, deps),
  };
}

export type { RegisterEntry };
