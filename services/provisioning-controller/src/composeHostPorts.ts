import { commandHostPorts, type Env } from './commandHost.js';
import { DbEntryHost } from './dbEntryHost.js';
import { FileDatabaseHandOver } from './dbHandOver.js';
import type { HostEntryPoint, HostPorts } from './executePorts.js';
import type { RunConfig } from './runConfig.js';
import { ControllerHost } from './controllerHost.js';
import { BackupEnrolHost, type BackupReceipts, type BackupRequests } from './backupEnrol.js';
import { EDGE_ENTRY_VERBS, EdgeEntryHost, isPrivateIpv4 } from './edgeEntryHost.js';
import type { PublishedHostnames } from './edgeHostnames.js';
import { GeneratedTenantEntryInputs } from './generatedSecrets.js';
import { FileGatewayHandOver, type GatewayHandOver } from './gatewayHandOver.js';
import { storageGatewayHostFor } from './storageGatewayHost.js';
import type { OwnerAddresses } from './ownerAddresses.js';
import { AwsCliProofStore } from './offlineProof.js';
import { SlotDeployHost } from './slotDeployHost.js';
import type { SlotKeys } from './slotKeys.js';
import {
  DB_ENTRY_VERBS,
  SshEntryTransport,
  hopConfigProblems,
  forbiddenIdentityProblems,
  type ForbiddenKey,
  type NamedEndpoint,
  type SshEndpoint,
  type SshEntryConfig,
} from './sshEntryTransport.js';
import { StatusClaims, TenantEntryHost, type TenantEntryInputs } from './tenantEntryHost.js';
import type { AppHostClaims } from './edgeEntryHost.js';
import {
  APP_DEPART_VERBS,
  AppHostDepartEntry,
  DB_DEPART_VERBS,
  DbHostDepartEntry,
} from './departEntryHost.js';

/**
 * The composition root's choice of host ports. By default every entry point is a configured
 * program (or a refusal). Only when the configuration has an `sshEntry` section does the app host
 * become the tenant entry adapter over the ssh transport, with the configured program as its
 * fallback for the steps it does not serve (the first deploy runs over the slot's own key, and the
 * controller makes that key). There is no default host and no default key path:
 * without the section nothing about ssh is read, checked or started.
 */

/** The deployment's sources the adapter needs and the configuration cannot hold: values, never a secret path. */
export interface HostComposition {
  /** Where the tenant entry adapter gets the secrets template and values, the stack parameters and the deploy key. */
  readonly tenantEntryInputs?: TenantEntryInputs;
  /** Where the controller makes the slot deploy key pair and reads it back; needed with `sshEntry`. */
  readonly slotKeys?: SlotKeys;
  /** The source of generated secret values; the operating system's random source when absent. */
  readonly random?: () => string;
  /** Where a tenant's owner address is read from when the secrets file pins none; absent, none is. */
  readonly ownerAddresses?: OwnerAddresses;
  /** Where the controller records the names it has published on the edge; needed with `edgeEntry`. */
  readonly edgeHostnames?: PublishedHostnames;
  /** The backup enrolment's request and result files, and its receipts; both needed for `enrol-backups` to run at all. */
  readonly backupRequests?: BackupRequests;
  readonly backupReceipts?: BackupReceipts;
  /** Serves `confirm-register-assignment` from the register the database holds; absent, the configured program does. */
  readonly registerConfirm?: HostEntryPoint;
}

/** The run must not start: the ssh entry point is configured and something about it is not usable. */
export class SshEntryStartupError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`The ssh entry point is not usable: ${problems.join('; ')}.`);
    this.name = 'SshEntryStartupError';
  }
}

/**
 * The settings one departure call uses: `sshEntry`'s known hosts, limits and config file, the
 * departure's own key and hops, and the one account it reaches.
 */
function departSsh(
  ssh: SshEntryConfig,
  depart: { readonly keyFile: string; readonly jumpHops: readonly SshEndpoint[] },
  target: SshEndpoint
): SshEntryConfig {
  return { ...ssh, keyFile: depart.keyFile, jumpHops: depart.jumpHops, target };
}

/**
 * Builds the run's host ports. When `sshEntry` is configured this asks the real ssh client what it
 * would apply to every hop (`hopConfigProblems`) before anything is built, and throws
 * `SshEntryStartupError` on any problem, so no approval is run over a hop that is not pinned.
 */
export async function composeHostPorts(
  config: RunConfig,
  env: Env,
  composition: HostComposition = {}
): Promise<HostPorts> {
  const commands = commandHostPorts(config.hosts, env);
  // The gateway's host serves `storage-gateway` only when its section is configured; its copies are
  // held in the hand-over directory of `dbEntry`, which the section requires.
  const gatewayHandOver: GatewayHandOver | undefined =
    config.storageGateway === undefined || config.dbEntry === undefined
      ? undefined
      : new FileGatewayHandOver(config.dbEntry.handOverDir);
  // The gateway's host asks the app host whether a site already has its secrets before a key is
  // disabled, so it needs the app host's status reader: the ssh transport, which only sshEntry gives.
  const withGateway = (
    ports: HostPorts,
    appHost: Pick<StatusClaims, 'statusOf'> | undefined
  ): HostPorts => {
    if (config.storageGateway === undefined || gatewayHandOver === undefined) return ports;
    if (appHost === undefined) {
      throw new SshEntryStartupError([
        'storageGateway needs sshEntry: the app host is asked before a media key is minted',
      ]);
    }
    return {
      ...ports,
      'storage-gateway': storageGatewayHostFor(config.storageGateway, gatewayHandOver, appHost),
    };
  };
  const ssh = config.sshEntry;
  if (ssh === undefined) return withGateway(commands, undefined);

  // The release key file is not checked here: the site rollout checks it at the start of its own
  // pass, so an unusable file stops that pass alone and never the controller.
  const problems = await hopConfigProblems(ssh, env);
  const db = config.dbEntry;
  const handOver = db === undefined ? undefined : new FileDatabaseHandOver(db.handOverDir);
  if (db === undefined || handOver === undefined) {
    problems.push('no dbEntry: nothing can supply the tenant database password');
  } else {
    problems.push(...(await handOver.problems()));
  }
  const edge = config.edgeEntry;
  const edgeSsh =
    edge === undefined
      ? undefined
      : {
          ...ssh,
          target: edge.target,
          jumpHops: edge.jumpHops,
          ...(edge.keyFile !== undefined && { keyFile: edge.keyFile }),
        };
  const depart = config.departEntry;
  if (depart !== undefined) {
    // The departure accounts are reached as the others are: no hop is trusted on its word. Each
    // hop must take the departure key, and no target or hop may list the entry key or the edge
    // key as an identity. The entry and departure share one ssh config, so a key listed on a
    // target or hop is reachable from it. A hop shared with the entry is named by its own Host
    // alias for departures, with the departure key alone as its identity.
    const forbidden: ForbiddenKey[] = [
      { name: 'sshEntry.keyFile (the entry key)', path: ssh.keyFile },
      ...(edge !== undefined && edge.keyFile !== undefined
        ? [{ name: 'edgeEntry.keyFile (the edge key)', path: edge.keyFile }]
        : []),
    ];
    const appSsh = departSsh(ssh, depart, depart.appTarget);
    const dbSsh = departSsh(ssh, depart, depart.dbTarget);
    const endpointsOf = (label: string, target: SshEndpoint): NamedEndpoint[] => [
      { name: `departEntry.${label}`, endpoint: target },
      ...depart.jumpHops.map((hop, i) => ({
        name: `departEntry.${label}: jumpHops[${String(i)}]`,
        endpoint: hop,
      })),
    ];
    problems.push(
      ...(await hopConfigProblems(appSsh, env)).map((p) => `departEntry.appHost: ${p}`),
      ...(await hopConfigProblems(dbSsh, env)).map((p) => `departEntry.dbHost: ${p}`),
      ...(await forbiddenIdentityProblems(
        appSsh,
        endpointsOf('appHost', depart.appTarget),
        forbidden,
        env
      )),
      ...(await forbiddenIdentityProblems(
        dbSsh,
        endpointsOf('dbHost', depart.dbTarget),
        forbidden,
        env
      ))
    );
  }
  if (edge !== undefined && edgeSsh !== undefined) {
    // The hops to the edge are checked as the app host's are: no hop is trusted on its word.
    problems.push(...(await hopConfigProblems(edgeSsh, env)).map((p) => `edgeEntry: ${p}`));
    // The edge proxies to the app host's private address, so the address the controller reaches
    // it on must be that address; a name is not one.
    if (!isPrivateIpv4(ssh.target.host)) {
      problems.push(
        'edgeEntry: sshEntry.target.host is not a private IPv4 address the edge can proxy to'
      );
    }
    if (composition.edgeHostnames === undefined) {
      problems.push('edgeEntry: no place to record the names published on the edge is available');
    }
  }
  if (problems.length > 0) throw new SshEntryStartupError(problems);
  if (composition.tenantEntryInputs === undefined) {
    throw new SshEntryStartupError([
      'no source of the tenant entry inputs (secrets, stack parameters, deploy key) is available',
    ]);
  }
  if (composition.slotKeys === undefined) {
    throw new SshEntryStartupError(['no place to make and keep the slot deploy keys is available']);
  }
  if (db === undefined || handOver === undefined) throw new SshEntryStartupError(['no dbEntry']);
  const transport = new SshEntryTransport(ssh, env);
  const dbTransport = new SshEntryTransport({ ...ssh, target: db.target }, env, DB_ENTRY_VERBS);
  const appHost = new TenantEntryHost({
    transport,
    inputs: new GeneratedTenantEntryInputs(
      composition.tenantEntryInputs,
      handOver,
      composition.random,
      composition.ownerAddresses,
      gatewayHandOver
    ),
    fallback: new SlotDeployHost({
      transport,
      keys: composition.slotKeys,
      fallback: commands['app-host'],
      requireImage: ssh.requireImageBeforeDeploy === true,
      ...(ssh.offlineAttestation !== undefined && {
        offlineAttestation: {
          store: new AwsCliProofStore(ssh.offlineAttestation),
          transport,
        },
      }),
    }),
  });
  // The edge's steps go over the same transport class, to its own account, behind a closed list of
  // two verbs. Without the section the configured program (or a refusal) serves the entry point.
  const edgeHost =
    edgeSsh === undefined || composition.edgeHostnames === undefined || edge === undefined
      ? commands['edge']
      : new EdgeEntryHost({
          transport: new SshEntryTransport(edgeSsh, env, EDGE_ENTRY_VERBS),
          claims: appHost,
          hostnames: composition.edgeHostnames,
          appHostIp: ssh.target.host,
          platformZone: edge.platformZone,
          fallback: commands['edge'],
        });
  // With no `departEntry` the two removal steps keep the entry point's existing behaviour, which
  // refuses them: the programs are not reached and nothing is removed.
  const appHostPort =
    depart === undefined
      ? appHost
      : new AppHostDepartEntry({
          transport: new SshEntryTransport(
            departSsh(ssh, depart, depart.appTarget),
            env,
            APP_DEPART_VERBS
          ),
          fallback: appHost,
        });
  const dbHostPort = new DbEntryHost({ transport: dbTransport, handOver });
  const dbHostDeparting =
    depart === undefined
      ? dbHostPort
      : new DbHostDepartEntry({
          transport: new SshEntryTransport(
            departSsh(ssh, depart, depart.dbTarget),
            env,
            DB_DEPART_VERBS
          ),
          fallback: dbHostPort,
        });
  return withGateway(
    {
      ...commands,
      edge: edgeHost,
      // The controller makes the slot key itself; its other steps keep their configured program.
      controller: new ControllerHost(
        composition.slotKeys,
        commands['controller'],
        composition.backupRequests === undefined || composition.backupReceipts === undefined
          ? undefined
          : new BackupEnrolHost(composition.backupRequests, composition.backupReceipts),
        composition.registerConfirm
      ),
      'db-host': dbHostDeparting,
      // The entry verbs first (secrets generated by the controller), then the first deploy over the
      // slot's own key, then the configured program.
      'app-host': appHostPort,
    },
    new StatusClaims(transport)
  );
}

/**
 * The app host's claims, read over the same ssh transport the run uses and checked the same way
 * (no hop is trusted on its word), and nothing more: no step, secret or key is made ready. For the
 * placement report, which runs outside any approval.
 */
export async function composeAppHostClaims(config: RunConfig, env: Env): Promise<AppHostClaims> {
  const ssh = config.sshEntry;
  if (ssh === undefined) {
    throw new SshEntryStartupError(['no sshEntry: there is no app host to ask for a claim']);
  }
  const problems = await hopConfigProblems(ssh, env);
  if (problems.length > 0) throw new SshEntryStartupError(problems);
  return new StatusClaims(new SshEntryTransport(ssh, env));
}
