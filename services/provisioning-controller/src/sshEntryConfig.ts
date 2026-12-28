import { isAbsolute, resolve } from 'node:path';
import type { TenantEntryFiles } from './fileTenantEntryInputs.js';
import { isPlatformZone } from './edgeEntryHost.js';
import {
  invalidSshSettings,
  type ForbiddenKey,
  type ReleaseRecordSettings,
  type SshEndpoint,
  type SshEntryConfig,
} from './sshEntryTransport.js';
import type { AttestationStoreSettings } from './offlineProof.js';

/**
 * The run configuration's optional `sshEntry` section: how the app host's forced command is
 * reached. Absent, nothing about ssh is read or started. Present, it carries no default: the key
 * file, the pinned known-hosts file, the hop list (empty for a direct host) and the target are all
 * named, and the same checks the transport makes when it is built are made here too, so a bad
 * value is named at configuration time.
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const REQUIRED_KEYS = ['keyFile', 'knownHostsFile', 'jumpHops', 'target', 'inputs'] as const;
const INPUT_KEYS = ['secretsFile', 'stackFile'] as const;
const OPTIONAL_INPUT_KEYS = ['ownersFile'] as const;

/** What the section holds: the transport's settings, and the files the tenant entry inputs are read from. */
export interface ParsedSshEntry {
  readonly transport: SshEntryConfig;
  readonly files: TenantEntryFiles;
}

function parseInputFiles(raw: unknown, problems: string[]): TenantEntryFiles | undefined {
  if (!isRecord(raw)) {
    problems.push('sshEntry.inputs is not an object');
    return undefined;
  }
  const before = problems.length;
  const known: readonly string[] = [...INPUT_KEYS, ...OPTIONAL_INPUT_KEYS];
  const extra = Object.keys(raw).filter((k) => !known.includes(k));
  if (extra.length > 0) problems.push(`sshEntry.inputs has unknown keys: ${extra.join(', ')}`);
  const notPath = (value: unknown): boolean =>
    typeof value !== 'string' || value.length === 0 || value.includes('\0') || !isAbsolute(value);
  for (const key of INPUT_KEYS) {
    if (notPath(raw[key])) problems.push(`sshEntry.inputs.${key} is not an absolute path`);
  }
  for (const key of OPTIONAL_INPUT_KEYS) {
    if (raw[key] !== undefined && notPath(raw[key])) {
      problems.push(`sshEntry.inputs.${key} is not an absolute path`);
    }
  }
  if (problems.length > before) return undefined;
  return {
    secretsFile: raw['secretsFile'] as string,
    stackFile: raw['stackFile'] as string,
    ...(raw['ownersFile'] !== undefined && { ownersFile: raw['ownersFile'] as string }),
  };
}
const OPTIONAL_KEYS = [
  'sshConfigFile',
  'sshProgram',
  'timeoutMs',
  'connectTimeoutSeconds',
  'maxOutputBytes',
  'maxPayloadBytes',
  'requireImageBeforeDeploy',
  'offlineAttestation',
  'releaseRecord',
] as const;
const ENDPOINT_KEYS = ['user', 'host', 'port'];

function parseEndpoint(name: string, raw: unknown, problems: string[]): SshEndpoint | undefined {
  if (!isRecord(raw)) {
    problems.push(`${name} is not an object`);
    return undefined;
  }
  const extra = Object.keys(raw).filter((k) => !ENDPOINT_KEYS.includes(k));
  if (extra.length > 0) problems.push(`${name} has unknown keys: ${extra.join(', ')}`);
  // Types are judged by `invalidSshSettings`, which names `<name>.user` and the like.
  return {
    user: raw['user'] as string,
    host: raw['host'] as string,
    ...(raw['port'] !== undefined && { port: raw['port'] as number }),
  };
}

/** Appends what is wrong to `problems`; returns the settings only when there is nothing wrong. */
export function parseSshEntry(raw: unknown, problems: string[]): ParsedSshEntry | undefined {
  const before = problems.length;
  if (!isRecord(raw)) {
    problems.push('sshEntry is not an object');
    return undefined;
  }
  const known: readonly string[] = [...REQUIRED_KEYS, ...OPTIONAL_KEYS];
  const unknown = Object.keys(raw).filter((k) => !known.includes(k));
  if (unknown.length > 0) problems.push(`sshEntry has unknown keys: ${unknown.join(', ')}`);
  for (const key of REQUIRED_KEYS) {
    if (raw[key] === undefined) problems.push(`sshEntry.${key} is required`);
  }

  const target =
    raw['target'] === undefined
      ? undefined
      : parseEndpoint('sshEntry.target', raw['target'], problems);
  let jumpHops: SshEndpoint[] | undefined;
  const rawHops = raw['jumpHops'];
  if (rawHops !== undefined) {
    if (!Array.isArray(rawHops)) problems.push('sshEntry.jumpHops is not a list');
    else {
      jumpHops = [];
      rawHops.forEach((hop: unknown, i) => {
        const parsed = parseEndpoint(`sshEntry.jumpHops[${String(i)}]`, hop, problems);
        if (parsed !== undefined) jumpHops?.push(parsed);
      });
    }
  }
  const files = raw['inputs'] === undefined ? undefined : parseInputFiles(raw['inputs'], problems);
  if (problems.length > before || target === undefined || jumpHops === undefined) return undefined;
  if (files === undefined) return undefined;

  const settings = {
    keyFile: raw['keyFile'] as string,
    knownHostsFile: raw['knownHostsFile'] as string,
    jumpHops,
    target,
    ...(raw['sshConfigFile'] !== undefined && { sshConfigFile: raw['sshConfigFile'] as string }),
    ...(raw['sshProgram'] !== undefined && { sshProgram: raw['sshProgram'] as string }),
    ...(raw['timeoutMs'] !== undefined && { timeoutMs: raw['timeoutMs'] as number }),
    ...(raw['connectTimeoutSeconds'] !== undefined && {
      connectTimeoutSeconds: raw['connectTimeoutSeconds'] as number,
    }),
    ...(raw['maxOutputBytes'] !== undefined && { maxOutputBytes: raw['maxOutputBytes'] as number }),
    ...(raw['maxPayloadBytes'] !== undefined && {
      maxPayloadBytes: raw['maxPayloadBytes'] as number,
    }),
    ...(raw['offlineAttestation'] !== undefined && {
      offlineAttestation: raw['offlineAttestation'] as AttestationStoreSettings,
    }),
    ...(raw['releaseRecord'] !== undefined && {
      releaseRecord: raw['releaseRecord'] as ReleaseRecordSettings,
    }),
    ...(raw['requireImageBeforeDeploy'] !== undefined && {
      requireImageBeforeDeploy: raw['requireImageBeforeDeploy'] as boolean,
    }),
  } satisfies SshEntryConfig;
  for (const name of invalidSshSettings(settings)) problems.push(`sshEntry.${name} is not usable`);
  return problems.length > before ? undefined : { transport: settings, files };
}

/** Where the tenant database host is reached and where the controller holds a minted password. */
export interface ParsedDbEntry {
  readonly target: SshEndpoint;
  readonly handOverDir: string;
}

/**
 * The `dbEntry` section: the tenant database host's account and the directory for the hand-over copy.
 * The key, pinned known-hosts file, hops and limits are `sshEntry`'s: one key reaches both targets.
 */
export function parseDbEntry(
  raw: unknown,
  ssh: SshEntryConfig,
  problems: string[]
): ParsedDbEntry | undefined {
  const before = problems.length;
  if (!isRecord(raw)) {
    problems.push('dbEntry is not an object');
    return undefined;
  }
  const unknown = Object.keys(raw).filter((k) => k !== 'target' && k !== 'handOverDir');
  if (unknown.length > 0) problems.push(`dbEntry has unknown keys: ${unknown.join(', ')}`);
  const dir = raw['handOverDir'];
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0') || !isAbsolute(dir)) {
    problems.push('dbEntry.handOverDir is not an absolute path');
  }
  const target =
    raw['target'] === undefined
      ? undefined
      : parseEndpoint('dbEntry.target', raw['target'], problems);
  if (raw['target'] === undefined) problems.push('dbEntry.target is required');
  if (target !== undefined) {
    for (const name of invalidSshSettings({ ...ssh, target })) {
      if (name.startsWith('target')) problems.push(`dbEntry.${name} is not usable`);
    }
  }
  if (problems.length > before || target === undefined) return undefined;
  return { target, handOverDir: dir as string };
}

/** Where the tenant edge's entry program is reached, and the platform zone a tenant's name sits under. */
export interface ParsedEdgeEntry {
  readonly target: SshEndpoint;
  readonly jumpHops: readonly SshEndpoint[];
  readonly platformZone: string;
  /** The key the edge's forced command accepts, when it is not `sshEntry`'s. */
  readonly keyFile?: string;
}

const EDGE_KEYS = ['target', 'jumpHops', 'platformZone', 'keyFile'];

/**
 * The `edgeEntry` section: the edge host's account, the hops that reach it (an empty list for a
 * direct host) and the platform zone. The known-hosts file, ssh config file and limits are
 * `sshEntry`'s; the key is too unless the section names its own, because which key the edge's
 * forced command accepts is the owner's to place.
 */
export function parseEdgeEntry(
  raw: unknown,
  ssh: SshEntryConfig,
  problems: string[]
): ParsedEdgeEntry | undefined {
  const before = problems.length;
  if (!isRecord(raw)) {
    problems.push('edgeEntry is not an object');
    return undefined;
  }
  const unknown = Object.keys(raw).filter((k) => !EDGE_KEYS.includes(k));
  if (unknown.length > 0) problems.push(`edgeEntry has unknown keys: ${unknown.join(', ')}`);
  for (const key of ['target', 'jumpHops', 'platformZone']) {
    if (raw[key] === undefined) problems.push(`edgeEntry.${key} is required`);
  }
  const target =
    raw['target'] === undefined
      ? undefined
      : parseEndpoint('edgeEntry.target', raw['target'], problems);
  let jumpHops: SshEndpoint[] | undefined;
  const rawHops = raw['jumpHops'];
  if (rawHops !== undefined) {
    if (!Array.isArray(rawHops)) problems.push('edgeEntry.jumpHops is not a list');
    else {
      jumpHops = [];
      rawHops.forEach((hop: unknown, i) => {
        const parsed = parseEndpoint(`edgeEntry.jumpHops[${String(i)}]`, hop, problems);
        if (parsed !== undefined) jumpHops?.push(parsed);
      });
    }
  }
  const zone = raw['platformZone'];
  if (zone !== undefined && !isPlatformZone(zone)) {
    problems.push('edgeEntry.platformZone is not a lower-case domain name');
  }
  const keyFile = raw['keyFile'];
  if (problems.length > before || target === undefined || jumpHops === undefined) return undefined;
  const settings = {
    ...ssh,
    target,
    jumpHops,
    ...(keyFile !== undefined && { keyFile: keyFile as string }),
  };
  // `ssh` was judged on its own, so whatever the merged settings get wrong is the section's.
  for (const name of invalidSshSettings(settings)) problems.push(`edgeEntry.${name} is not usable`);
  if (problems.length > before) return undefined;
  return {
    target,
    jumpHops,
    platformZone: zone as string,
    ...(keyFile !== undefined && { keyFile: keyFile as string }),
  };
}

/** Where the two departure programs are reached: each host's own account, and the hops to them. */
export interface ParsedDepartEntry {
  readonly appTarget: SshEndpoint;
  readonly dbTarget: SshEndpoint;
  /** The hops to both accounts, empty for a direct host. Each takes the departure key only. */
  readonly jumpHops: readonly SshEndpoint[];
  /** The departure key: its own, never `sshEntry`'s, so a key that removes cannot also set up. */
  readonly keyFile: string;
}

const DEPART_KEYS = ['appHost', 'dbHost', 'jumpHops', 'keyFile'] as const;

/**
 * The `departEntry` section: the two departure accounts and the key they accept. Absent, both
 * removal steps have no program and are refused. The hops are named here, as `edgeEntry`'s are;
 * the known-hosts file and limits are
 * `sshEntry`'s; the key is named here and has no default.
 */
export function parseDepartEntry(
  raw: unknown,
  ssh: SshEntryConfig,
  problems: string[],
  /** The keys the departure must not share: the entry key and, when there is one, the edge's. */
  entryKeys: readonly ForbiddenKey[] = []
): ParsedDepartEntry | undefined {
  const before = problems.length;
  if (!isRecord(raw)) {
    problems.push('departEntry is not an object');
    return undefined;
  }
  const unknown = Object.keys(raw).filter((k) => !(DEPART_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) problems.push(`departEntry has unknown keys: ${unknown.join(', ')}`);
  const key = raw['keyFile'];
  if (typeof key !== 'string' || key.length === 0 || key.includes('\0') || !isAbsolute(key)) {
    problems.push('departEntry.keyFile is not an absolute path');
  } else {
    // Compared as resolved paths, so a spelling of the same file is the same key.
    for (const shared of entryKeys) {
      if (resolve(key) === resolve(shared.path)) {
        problems.push(`departEntry.keyFile is the same key as ${shared.name}`);
      }
    }
  }
  const appTarget =
    raw['appHost'] === undefined
      ? undefined
      : parseEndpoint('departEntry.appHost', raw['appHost'], problems);
  const dbTarget =
    raw['dbHost'] === undefined
      ? undefined
      : parseEndpoint('departEntry.dbHost', raw['dbHost'], problems);
  if (raw['appHost'] === undefined) problems.push('departEntry.appHost is required');
  if (raw['dbHost'] === undefined) problems.push('departEntry.dbHost is required');
  // Exactly as `edgeEntry` declares its hops: a list, empty for a direct host, and required.
  let jumpHops: SshEndpoint[] | undefined;
  const rawHops = raw['jumpHops'];
  if (rawHops === undefined) {
    problems.push('departEntry.jumpHops is required (an empty list for a direct host)');
  } else if (!Array.isArray(rawHops)) {
    problems.push('departEntry.jumpHops is not a list');
  } else {
    jumpHops = [];
    rawHops.forEach((hop: unknown, i) => {
      const parsed = parseEndpoint(`departEntry.jumpHops[${String(i)}]`, hop, problems);
      if (parsed !== undefined) jumpHops?.push(parsed);
    });
  }
  // Each target is judged with its own hops, as the edge's is: they are the departure's own.
  for (const [label, target] of [
    ['appHost', appTarget],
    ['dbHost', dbTarget],
  ] as const) {
    if (target === undefined || jumpHops === undefined || typeof key !== 'string') continue;
    for (const name of invalidSshSettings({ ...ssh, keyFile: key, target, jumpHops })) {
      problems.push(`departEntry.${label}: ${name} is not usable`);
    }
  }
  if (
    problems.length > before ||
    appTarget === undefined ||
    dbTarget === undefined ||
    jumpHops === undefined
  ) {
    return undefined;
  }
  return { appTarget, dbTarget, jumpHops, keyFile: key as string };
}
