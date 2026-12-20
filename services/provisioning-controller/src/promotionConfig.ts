import { isAbsolute } from 'node:path';
import type { SshEndpoint, SshEntryConfig } from './sshEntryTransport.js';

/**
 * The promotion's settings in the run configuration (`promotion`). Absent or `enabled: false` it
 * is off: nothing here is read, and a direct sign-up starts, plans and runs exactly as it did.
 * With `enabled: true` every setting is required, and each one that is missing or unusable is
 * named (by its key in the configuration, never by what it held) and the controller does not start.
 */
export interface PromotionConfig {
  /** The controller's own directory for the promotion's ledger, spooled bundles and failed marks. */
  readonly promotionDir: string;
  /** The broker's address, with no path. */
  readonly brokerUrl: string;
  /** A file holding the controller's Ed25519 broker key, 32 raw bytes. */
  readonly brokerKeyFile: string;
  /** The demo bindings file: which slots each demo is on. */
  readonly bindingsFile: string;
  /** How the demo host's forced commands are reached: `export-approved` and `send-bundle`. */
  readonly demoSsh: SshEntryConfig;
}

const KEYS = ['enabled', 'promotionDir', 'brokerUrl', 'brokerKeyFile', 'bindingsFile', 'demoSsh'];
const PATHS = ['promotionDir', 'brokerKeyFile', 'bindingsFile'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const text = (v: unknown): v is string => typeof v === 'string' && v !== '' && !v.includes('\0');

function endpoint(name: string, raw: unknown, problems: string[]): SshEndpoint | undefined {
  if (!isRecord(raw) || !text(raw['user']) || !text(raw['host'])) {
    problems.push(`${name} is not an object with a user and a host`);
    return undefined;
  }
  const port = raw['port'];
  if (
    port !== undefined &&
    !(typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536)
  ) {
    problems.push(`${name}.port is not a port number`);
    return undefined;
  }
  return {
    user: raw['user'],
    host: raw['host'],
    ...(port !== undefined && { port: port as number }),
  };
}

/** The demo host's ssh settings; each missing or unusable one is named. The transport checks the rest when it is made. */
function parseDemoSsh(raw: unknown, problems: string[]): SshEntryConfig | undefined {
  const before = problems.length;
  if (!isRecord(raw)) {
    problems.push('promotion.demoSsh is not set to an object');
    return undefined;
  }
  const known = [
    'keyFile',
    'knownHostsFile',
    'sshConfigFile',
    'jumpHops',
    'target',
    'sshProgram',
    'connectTimeoutSeconds',
  ];
  const unknown = Object.keys(raw).filter((k) => !known.includes(k));
  if (unknown.length > 0)
    problems.push(`promotion.demoSsh has unknown keys: ${unknown.join(', ')}`);
  for (const key of ['keyFile', 'knownHostsFile'] as const) {
    if (!text(raw[key]) || !isAbsolute(raw[key]))
      problems.push(`promotion.demoSsh.${key} is not set to an absolute path`);
  }
  const target =
    raw['target'] === undefined
      ? undefined
      : endpoint('promotion.demoSsh.target', raw['target'], problems);
  if (raw['target'] === undefined) problems.push('promotion.demoSsh.target is not set');
  const hops: SshEndpoint[] = [];
  const rawHops = raw['jumpHops'] ?? [];
  if (!Array.isArray(rawHops)) problems.push('promotion.demoSsh.jumpHops is not a list');
  else {
    rawHops.forEach((hop: unknown, i) => {
      const parsed = endpoint(`promotion.demoSsh.jumpHops[${String(i)}]`, hop, problems);
      if (parsed !== undefined) hops.push(parsed);
    });
  }
  if (problems.length > before || target === undefined) return undefined;
  return {
    keyFile: raw['keyFile'] as string,
    knownHostsFile: raw['knownHostsFile'] as string,
    jumpHops: hops,
    target,
    ...(text(raw['sshConfigFile']) && { sshConfigFile: raw['sshConfigFile'] }),
    ...(text(raw['sshProgram']) && { sshProgram: raw['sshProgram'] }),
    ...(typeof raw['connectTimeoutSeconds'] === 'number' && {
      connectTimeoutSeconds: raw['connectTimeoutSeconds'],
    }),
  };
}

/** `undefined` when the switch is off. Problems are appended, one per setting, each naming its key. */
export function parsePromotionConfig(
  raw: unknown,
  problems: string[]
): PromotionConfig | undefined {
  if (!isRecord(raw)) {
    problems.push('promotion is not an object');
    return undefined;
  }
  const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k));
  if (unknown.length > 0) problems.push(`promotion has unknown keys: ${unknown.join(', ')}`);
  const enabled = raw['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    problems.push('promotion.enabled is not true or false');
    return undefined;
  }
  if (enabled !== true) return undefined;
  const found: Partial<Record<(typeof PATHS)[number], string>> = {};
  for (const key of PATHS) {
    const value = raw[key];
    if (typeof value !== 'string' || value === '' || value.includes('\0') || !isAbsolute(value)) {
      problems.push(`promotion.${key} is not set to an absolute path`);
    } else {
      found[key] = value;
    }
  }
  const url = raw['brokerUrl'];
  let brokerUrl: string | undefined;
  if (typeof url === 'string') {
    try {
      const parsed = new URL(url);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.pathname === '/'
      ) {
        brokerUrl = url;
      }
    } catch {
      brokerUrl = undefined;
    }
  }
  const demoSsh = parseDemoSsh(raw['demoSsh'], problems);
  if (brokerUrl === undefined)
    problems.push('promotion.brokerUrl is not set to an http(s) address with no path');
  if (
    brokerUrl === undefined ||
    demoSsh === undefined ||
    found.promotionDir === undefined ||
    found.brokerKeyFile === undefined ||
    found.bindingsFile === undefined
  ) {
    return undefined;
  }
  return {
    promotionDir: found.promotionDir,
    brokerUrl,
    brokerKeyFile: found.brokerKeyFile,
    bindingsFile: found.bindingsFile,
    demoSsh,
  };
}
