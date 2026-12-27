import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { statSync } from 'node:fs';
import { createServer as createContractListener } from '../generated/server.js';
import { same } from './auth.js';
import { signApproval } from './approvalSignature.js';
import { createHandlers, type ApprovalSources } from './handlers.js';
import { fileCredentials, type CredentialProblem } from './credentials.js';
import type { DocumentsGate } from './documentsGate.js';
import { DemoRegisterError, readDemoRegister } from './demoRegister.js';
import { readSeed } from './seedFile.js';
import { ProvisioningStore } from './store.js';
import { GoneTenants } from './goneTenants.js';
import {
  readOwners,
  readState,
  restoreOwners,
  snapshotOwners,
  writeApprovals,
  writeOwners,
  writeState,
} from './stateFile.js';
import { ServiceConfigError, type ServiceConfig } from './config.js';
import {
  isServed,
  TenantSourceError,
  type RegisterRow,
  type RegisterSnapshot,
  type TenantSource,
} from './tenantSource.js';

export interface ServiceOptions {
  readonly config: ServiceConfig;
  /**
   * What an approval waits on: that the tenant has accepted the current
   * documents. Required: there is no service without one, so no approval can
   * go through unchecked.
   */
  readonly documents: DocumentsGate;
  /**
   * Where the tenants come from. Given, they are the portal database's register, read afresh
   * for every call that carries a credential, and the register of demos is not read. Left out,
   * they are the register of demos. The configuration and this must agree: a configuration that
   * asks for the database and is given no source does not start, so a missing source is never
   * quietly the file.
   */
  readonly tenants?: TenantSource;
  /** Time source; a test passes a fixed one. */
  readonly now?: () => Date;
  /** Id source; a test passes a counter. */
  readonly newId?: () => string;
  /**
   * Approval signing (workspace#5359). Given, each approval is signed with the key at `keyPath`,
   * and names the tenant's site name and the demo's own id, both read at the approval. Left out, nothing is
   * signed and nothing is read.
   */
  readonly approvalSigning?: {
    readonly keyPath: string;
    readonly sources: ApprovalSources;
  };
  /** Told of anything the service cannot do, as a short code and never a value. */
  readonly onProblem?: (code: string) => void;
  /** Called with whatever the generated server turns into a 500. */
  readonly onError?: (error: unknown) => void;
}

/** What a tenant's credential looks like: the 64 lower-case hex digits of an HMAC-SHA256. */
const TENANT_CREDENTIAL_SHAPE = /^[0-9a-f]{64}$/;

/**
 * Whether a call carries something that could be a credential: a value in either header that is
 * the owner's credential, or has the shape of a tenant's. Anything else matches no credential
 * whatever the register says, so the call is answered 401 as it would be after a read, and the
 * register is not read for it. A value of the right shape is read for, because only the register
 * can say whether it was issued to a tenant (403) or to nobody (401).
 */
export function mightBeCredential(request: IncomingMessage, owner: string): boolean {
  let possible = false;
  for (const name of ['x-owner-credential', 'x-tenant-credential']) {
    const value = request.headers[name];
    if (typeof value !== 'string') continue;
    // The owner's credential is compared as everywhere else, in constant time, first and for
    // every header given: the answer never depends on where an earlier value ended the search.
    const isOwner = same(value, owner);
    const shaped = TENANT_CREDENTIAL_SHAPE.test(value);
    possible = possible || isOwner || shaped;
  }
  return possible;
}

export interface Service {
  readonly server: Server;
  readonly store: ProvisioningStore;
}

/**
 * The real provisioning API: the contract's generated server over a store that
 * is written down after every change and read back at start. It differs from
 * the in-memory mock in four ways. Its credentials are files, read on every
 * call. Its tenants come from the register of demos, looked at again whenever
 * the register's file changes, or, when it is given a `TenantSource`, from the portal
 * database's register as it is for each call. Its state survives a restart. And an approval
 * does not finish provisioning: the tenant stays `provisioning` until the
 * executor, which is not wired to this service yet, says otherwise.
 *
 * Throws `StateFileError` if the state it finds is damaged: it does not start
 * on state it cannot trust.
 */
export function createService(options: ServiceOptions): Service {
  const { config } = options;
  const report = options.onProblem ?? (() => undefined);
  const source = options.tenants;
  if (source === undefined && config.registerDatabase !== undefined) {
    throw new ServiceConfigError('the database tenant source is configured but was not given');
  }
  const demosFile = config.demosFile;
  if (source === undefined && demosFile === undefined) {
    throw new ServiceConfigError('PROVISIONING_DEMOS_FILE is not set');
  }

  // Database mode only: the register as it was when the call now being answered arrived. Held per
  // call, never shared, so one call can never be answered from another's rows. Outside a call
  // there is none, and nothing is served.
  const scope = new AsyncLocalStorage<RegisterSnapshot>();
  let self: ProvisioningStore | undefined;
  const admits =
    source === undefined
      ? undefined
      : (tenantId: string): boolean => {
          const snapshot = scope.getStore();
          return (
            snapshot !== undefined &&
            self !== undefined &&
            isServed(snapshot.rowOf(tenantId), self.hasDeparture(tenantId))
          );
        };
  const servedRows = (): RegisterRow[] => {
    const snapshot = scope.getStore();
    if (snapshot === undefined || admits === undefined) return [];
    return snapshot.rows.filter((row) => admits(row.tenantId));
  };
  const servedIds = (): string[] => servedRows().map((row) => row.tenantId);

  let registerStamp = '';
  const refreshRegister = (store: ProvisioningStore): void => {
    if (source !== undefined || demosFile === undefined) return;
    let stamp: string;
    try {
      const info = statSync(demosFile);
      stamp = `${String(info.mtimeMs)}:${String(info.size)}:${String(info.ino)}`;
    } catch {
      if (registerStamp !== 'unreadable') report('demo-register-unreadable');
      registerStamp = 'unreadable';
      return;
    }
    if (stamp === registerStamp) return;
    try {
      for (const entry of readDemoRegister(demosFile)) {
        store.seedDemo(
          entry.demo,
          entry.tenantId,
          entry.demo.address === null ? [] : [entry.demo.address]
        );
      }
      registerStamp = stamp;
    } catch (error) {
      registerStamp = stamp;
      report(error instanceof DemoRegisterError ? 'demo-register-unusable' : 'demo-register-error');
    }
  };

  // The seed is applied whenever the seed file or the register changes: a tenant the
  // register does not name yet gets its request once the register names it.
  let seedKey = '';
  const refreshSeed = (store: ProvisioningStore): void => {
    if (config.seedFile === undefined) return;
    // What the register said when the seed was last applied: the file's stamp, or in database
    // mode the register of the call being answered. With none, nothing is applied yet.
    const registered = source === undefined ? registerStamp : scope.getStore()?.digest;
    if (registered === undefined) return;
    let stamp: string;
    try {
      const info = statSync(config.seedFile);
      stamp = `${String(info.mtimeMs)}:${String(info.size)}:${String(info.ino)}`;
    } catch (error) {
      // No seed file is no seed: a deployment that does not use one is not reported.
      stamp = (error as { code?: string }).code === 'ENOENT' ? 'absent' : 'unreadable';
    }
    const key = `${stamp}|${registered}`;
    if (key === seedKey) return;
    // Set before the requests are recorded: recording reads the store, which calls back here.
    seedKey = key;
    if (stamp === 'absent') return;
    let requests: ReturnType<typeof readSeed>;
    try {
      requests = readSeed(config.seedFile);
    } catch {
      report('seed-unusable');
      return;
    }
    for (const request of requests) {
      const outcome = store.seedRequest(request.tenantId, request.tier);
      if (outcome.kind === 'refused') report(`seed-${outcome.reason}`);
    }
  };
  const refreshAll = (store: ProvisioningStore): void => {
    refreshRegister(store);
    refreshSeed(store);
  };

  // The store's own `refresh` needs the store, so it is set up after it exists.
  const signing = options.approvalSigning;
  const store = new ProvisioningStore({
    ...(signing === undefined
      ? {}
      : {
          approvalSigning: {
            sign: (fields) => signApproval(fields, signing.keyPath),
          },
        }),
    ...(admits === undefined ? {} : { admits }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    settleOnApprove: false,
    refresh: () => {
      if (self !== undefined) refreshAll(self);
    },
    onChange: (state, owners) => {
      // The owners file is the only file that holds an address, so it is written first. If the
      // state then fails, the owners file goes back to its exact earlier text, and the change is
      // refused: no address is left behind for a tenant the state does not show as approved.
      const ownersBefore = snapshotOwners(config.stateDir);
      try {
        writeOwners(config.stateDir, owners);
        writeState(config.stateDir, state);
      } catch (error) {
        try {
          restoreOwners(config.stateDir, ownersBefore);
        } catch {
          report('owners-not-restored');
        }
        throw error;
      }
      try {
        writeApprovals(config.stateDir, state);
      } catch {
        report('approvals-ledger-not-written');
      }
    },
  });
  self = store;

  const saved = readState(config.stateDir);
  if (saved !== undefined) store.restore(saved);
  store.restoreOwners(readOwners(config.stateDir));
  refreshAll(store);

  const credentials = fileCredentials(
    config.ownerCredentialFile,
    config.tenantKeyFile,
    source === undefined ? () => store.tenantIds() : servedIds,
    (problem: CredentialProblem | undefined) => {
      if (problem !== undefined) report(problem);
    },
    admits
  );
  const contract = createContractListener(
    createHandlers(store, credentials, options.documents, signing?.sources),
    {
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    }
  );
  const gone = new GoneTenants(config.stateDir, options.now ?? (() => new Date()));
  const serveFromRegister = async (
    request: IncomingMessage,
    response: ServerResponse,
    from: TenantSource
  ): Promise<void> => {
    let snapshot: RegisterSnapshot;
    try {
      snapshot = await from.snapshot();
    } catch (error) {
      // The register could not be read, so nobody can be said to be a tenant: the call is refused
      // before anything is looked at, and so nothing is recorded. The code says why; nothing else does.
      report(`tenant-register-${error instanceof TenantSourceError ? error.problem : 'error'}`);
      request.resume();
      response.writeHead(503, { 'content-type': 'application/problem+json' });
      response.end('{"title":"tenant-register-unavailable","status":503}');
      return;
    }
    scope.run(snapshot, () => {
      for (const row of servedRows()) store.seedKnownTenant(row.tenantId, row.demoId);
      try {
        // Every row counts here, served or not: only a tenant with no row at all is gone.
        const registered = new Set(snapshot.rows.map((row) => row.tenantId));
        store.forgetTickets(gone.after(registered, store.ticketHolders()));
      } catch {
        // Nothing was deleted and the next call tries again: the call itself is still answered.
        report('tickets-not-forgotten');
      }
      contract(request, response);
    });
  };
  const server = createHttpServer((request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    // A call with no credential is refused (401) before anything about a tenant is looked at, so
    // it does not cost the database a read.
    if (source === undefined || !mightBeCredential(request, credentials.owner)) {
      contract(request, response);
      return;
    }
    void serveFromRegister(request, response, source);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return { server, store };
}
