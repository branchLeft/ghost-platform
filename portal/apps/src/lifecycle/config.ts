import { isAbsolute } from 'node:path';
import { SLOT_COUNT } from 'ghost-platform-portal-data/provisioner';
import { parsePort, readText, type FileReader } from '../shell/config.js';
import { assertHeaderValue, validateContact } from '../tenant/supportValidation.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Every setting the lifecycle worker reads, by name. Public values only; the two secrets are files. */
export const LIFECYCLE_VARIABLES = {
  databaseUrlFile: 'LIFECYCLE_DATABASE_URL_FILE',
  brokerUrl: 'LIFECYCLE_BROKER_URL',
  brokerKeyFile: 'LIFECYCLE_BROKER_KEY_FILE',
  estateFile: 'LIFECYCLE_ESTATE_FILE',
  sinkDir: 'LIFECYCLE_SINK_DIR',
  stateDir: 'LIFECYCLE_STATE_DIR',
  slots: 'LIFECYCLE_SLOTS',
  ownerEmail: 'OWNER_DUE_DILIGENCE_EMAIL',
  smtpHost: 'LIFECYCLE_SMTP_HOST',
  smtpPort: 'LIFECYCLE_SMTP_PORT',
  smtpUser: 'LIFECYCLE_SMTP_USER',
  smtpPasswordFile: 'LIFECYCLE_SMTP_PASSWORD_FILE',
  smtpSender: 'LIFECYCLE_SMTP_SENDER',
} as const;

/** The owner copy's mail login, in the shape `createOwnerMailer` takes. The password is a secret: never log it. */
export interface LifecycleSmtp {
  readonly host: string;
  readonly port: number;
  /** Always STARTTLS: the submission port the mail server offers. */
  readonly security: 'STARTTLS';
  readonly user: string;
  readonly password: string;
  /** What the recipient sees and answers. It may differ from `user`, but only within the same mail domain. */
  readonly sender: string;
}

export interface LifecycleConfig {
  /** The provisioner login's connection URL, read from its file. A secret: never log it. */
  readonly databaseUrl: string;
  readonly brokerUrl: string;
  /** Path of the 32 raw bytes of the broker signing key. The caller reads it. */
  readonly brokerKeyFile: string;
  /** Path of the demo estate as JSON. The caller reads it. */
  readonly estateFile: string;
  readonly sinkDir: string;
  readonly stateDir: string;
  /** The slots the worker may use, each 0 to SLOT_COUNT - 1, no repeats, in the order given. */
  readonly slots: readonly number[];
  readonly ownerEmail: string;
  readonly smtp: LifecycleSmtp;
}

/**
 * The configuration is missing or malformed. It names the variables and
 * nothing else: no value, no path, no file content reaches the message.
 */
export class LifecycleConfigError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    super(`the lifecycle worker's configuration is missing or invalid: ${variables.join(', ')}`);
    this.name = 'LifecycleConfigError';
    this.variables = variables;
  }
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

function pathOf(value: string | undefined): string | undefined {
  return present(value) && isAbsolute(value.trim()) ? value.trim() : undefined;
}

function addressOf(value: string | undefined): string | undefined {
  if (!present(value)) return undefined;
  try {
    assertHeaderValue(value);
    return validateContact(value);
  } catch {
    return undefined;
  }
}

/** The mail domain of an address `addressOf` accepted, in lower case. */
function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

function brokerUrlOf(value: string | undefined): string | undefined {
  if (!present(value)) return undefined;
  try {
    const url = new URL(value.trim());
    const http = url.protocol === 'http:' || url.protocol === 'https:';
    return http && url.username === '' && url.password === '' ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function databaseUrlOf(text: string | undefined): string | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  try {
    const url = new URL(text.trim());
    return url.protocol === 'postgres:' || url.protocol === 'postgresql:' ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

function portOf(value: string | undefined): number | undefined {
  if (!present(value) || !/^\d{1,5}$/.test(value.trim())) return undefined;
  try {
    return parsePort(value.trim(), 0);
  } catch {
    return undefined;
  }
}

/** A comma-separated list of whole slot numbers, each in range, none repeated. */
function slotsOf(value: string | undefined): readonly number[] | undefined {
  if (!present(value)) return undefined;
  const parts = value.split(',').map((part) => part.trim());
  const slots: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d?)$/.test(part)) return undefined;
    const slot = Number(part);
    if (slot >= SLOT_COUNT || slots.includes(slot)) return undefined;
    slots.push(slot);
  }
  return slots;
}

/** The trimmed text, or undefined when there is none. */
function nonEmpty(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/** Reads a file once; anything that goes wrong is undefined, never an error carrying the path. */
function readOnce(read: FileReader, path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    return read(path);
  } catch {
    return undefined;
  }
}

/**
 * The worker's settings from its environment. Fail closed: anything missing or
 * malformed throws one `LifecycleConfigError` naming every such variable (never
 * a value), so a bad unit file is fixed in one go and nothing half-configured
 * runs. Each credential file (`*_FILE`) is read once. The broker key and the
 * estate are paths here: the caller reads those, the key as raw bytes.
 *
 * @throws LifecycleConfigError
 */
export function loadLifecycleConfig(env: Env, read: FileReader = readText): LifecycleConfig {
  const names = LIFECYCLE_VARIABLES;
  const bad: string[] = [];
  const need = <T>(value: T | undefined, name: string): T | undefined => {
    if (value === undefined) bad.push(name);
    return value;
  };

  const databaseUrl = need(
    databaseUrlOf(readOnce(read, pathOf(env[names.databaseUrlFile]))),
    names.databaseUrlFile
  );
  const brokerUrl = need(brokerUrlOf(env[names.brokerUrl]), names.brokerUrl);
  const brokerKeyFile = need(pathOf(env[names.brokerKeyFile]), names.brokerKeyFile);
  const estateFile = need(pathOf(env[names.estateFile]), names.estateFile);
  const sinkDir = need(pathOf(env[names.sinkDir]), names.sinkDir);
  const stateDir = need(pathOf(env[names.stateDir]), names.stateDir);
  const slots = need(slotsOf(env[names.slots]), names.slots);
  const ownerEmail = need(addressOf(env[names.ownerEmail]), names.ownerEmail);
  const host = need(
    present(env[names.smtpHost]) ? env[names.smtpHost]?.trim() : undefined,
    names.smtpHost
  );
  const port = need(portOf(env[names.smtpPort]), names.smtpPort);
  const user = need(addressOf(env[names.smtpUser]), names.smtpUser);
  const password = need(
    nonEmpty(readOnce(read, pathOf(env[names.smtpPasswordFile]))),
    names.smtpPasswordFile
  );
  const sender = need(addressOf(env[names.smtpSender]), names.smtpSender);
  if (sender !== undefined && user !== undefined && domainOf(sender) !== domainOf(user)) {
    bad.push(names.smtpSender, names.smtpUser);
  }

  if (
    bad.length > 0 ||
    databaseUrl === undefined ||
    brokerUrl === undefined ||
    brokerKeyFile === undefined ||
    estateFile === undefined ||
    sinkDir === undefined ||
    stateDir === undefined ||
    slots === undefined ||
    ownerEmail === undefined ||
    host === undefined ||
    port === undefined ||
    user === undefined ||
    password === undefined ||
    sender === undefined
  ) {
    throw new LifecycleConfigError([...new Set(bad)]);
  }
  return {
    databaseUrl,
    brokerUrl,
    brokerKeyFile,
    estateFile,
    sinkDir,
    stateDir,
    slots,
    ownerEmail,
    smtp: { host, port, security: 'STARTTLS', user, password, sender },
  };
}
