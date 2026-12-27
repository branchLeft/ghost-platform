// Settings come from the environment. A bad value stops the start, and the error names the setting only.

export class ConfigError extends Error {
  constructor(setting: string, why: string) {
    super(`${setting}: ${why}`);
    this.name = 'ConfigError';
  }
}

/** One plain address: a local part and a domain of ASCII labels. No display name, comma, space or line break. */
const PLAIN_ADDRESS = /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export interface Config {
  siteUrl: string;
  senderAddress: string;
  spoolHost: string;
  spoolPort: number;
  spoolUser: string | undefined;
  spoolPassword: string | undefined;
  smtpPort: number;
  healthPort: number;
  budgetMs: number;
  maxMessageBytes: number;
  maxSessions: number;
  db: {
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
  };
}

type Env = Record<string, string | undefined>;

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(name, 'must be a whole number');
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(name, `must be between ${min} and ${max}`);
  return n;
}

function required(env: Env, name: string): string {
  const v = env[name] ?? '';
  if (v === '') throw new ConfigError(name, 'is required');
  return v;
}

export function loadConfig(env: Env): Config {
  const siteRaw = env.SITE_URL ?? '';
  let site: URL;
  try {
    site = new URL(siteRaw);
  } catch {
    throw new ConfigError('SITE_URL', 'must be an https origin');
  }
  if (
    site.protocol !== 'https:' ||
    (site.pathname !== '/' && site.pathname !== '') ||
    site.search ||
    site.hash
  ) {
    throw new ConfigError('SITE_URL', 'must be an https origin with no path');
  }
  const spoolHost = env.SPOOL_HOST ?? '';
  if (spoolHost === '') throw new ConfigError('SPOOL_HOST', 'is required');
  // The From header and the spool's MAIL FROM both use this address. The spool accepts only the site's own
  // sending domain, so this is set from the same place as the site's own sending address (see README).
  const senderAddress = required(env, 'SENDER_ADDRESS');
  if (senderAddress.length > 254 || !PLAIN_ADDRESS.test(senderAddress))
    throw new ConfigError('SENDER_ADDRESS', 'must be one plain address, e.g. hello@example.org');

  return {
    siteUrl: site.origin,
    senderAddress,
    spoolHost,
    spoolPort: integer(env, 'SPOOL_PORT', 25, 1, 65535),
    spoolUser: env.SPOOL_USER || undefined,
    spoolPassword: env.SPOOL_PASSWORD || undefined,
    smtpPort: integer(env, 'SMTP_PORT', 25, 1, 65535),
    healthPort: integer(env, 'HEALTH_PORT', 8080, 1, 65535),
    // Ghost's own SMTP time-outs are 5 s to connect and 5 s for the greeting (render-core renders them),
    // so the whole send must finish before 5 s.
    budgetMs: integer(env, 'SEND_BUDGET_MS', 4000, 1, 4999),
    maxMessageBytes: integer(env, 'MAX_MESSAGE_BYTES', 262144, 1024, 10485760),
    maxSessions: integer(env, 'MAX_SESSIONS', 16, 1, 64),
    db: {
      host: required(env, 'DB_HOST'),
      port: integer(env, 'DB_PORT', 3306, 1, 65535),
      name: required(env, 'DB_NAME'),
      user: required(env, 'DB_USER'),
      password: env.DB_PASSWORD ?? '',
    },
  };
}
