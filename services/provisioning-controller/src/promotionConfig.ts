import { isAbsolute } from 'node:path';

/**
 * The promotion's settings in the run configuration (`promotion`). Absent or `enabled: false` it
 * is off: nothing here is read, and a direct sign-up starts, plans and runs exactly as it did.
 * With `enabled: true` every setting is required, and each one that is missing or unusable is
 * named (by its key in the configuration, never by what it held) and the controller does not start.
 */
export interface PromotionConfig {
  /** The provisioning service's state directory: `state.json` is read from it and PROMOTED written to it. */
  readonly stateDir: string;
  /** The controller's own directory for the promotion's ledger, spooled bundles and failed marks. */
  readonly promotionDir: string;
  /** The broker's address, with no path. */
  readonly brokerUrl: string;
  /** A file holding the controller's Ed25519 broker key, 32 raw bytes. */
  readonly brokerKeyFile: string;
  /** The demo bindings file: which slots each demo is on. */
  readonly bindingsFile: string;
}

const KEYS = ['enabled', 'stateDir', 'promotionDir', 'brokerUrl', 'brokerKeyFile', 'bindingsFile'];
const PATHS = ['stateDir', 'promotionDir', 'brokerKeyFile', 'bindingsFile'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `undefined` when the switch is off. Problems are appended, one per setting, each naming its key. */
export function parsePromotionConfig(raw: unknown, problems: string[]): PromotionConfig | undefined {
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
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.pathname === '/') {
        brokerUrl = url;
      }
    } catch {
      brokerUrl = undefined;
    }
  }
  if (brokerUrl === undefined) problems.push('promotion.brokerUrl is not set to an http(s) address with no path');
  if (
    brokerUrl === undefined ||
    found.stateDir === undefined ||
    found.promotionDir === undefined ||
    found.brokerKeyFile === undefined ||
    found.bindingsFile === undefined
  ) {
    return undefined;
  }
  return {
    stateDir: found.stateDir,
    promotionDir: found.promotionDir,
    brokerUrl,
    brokerKeyFile: found.brokerKeyFile,
    bindingsFile: found.bindingsFile,
  };
}
