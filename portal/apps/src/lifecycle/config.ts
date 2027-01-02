import { isAbsolute } from 'node:path';
import { SLOT_COUNT } from 'ghost-platform-portal-data/provisioner';
import { listedAccepts } from '../frontdoor/audience.js';
import { parseAcceptance } from '../shell/acceptance.js';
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
  arrivalAccounts: 'LIFECYCLE_ARRIVAL_ACCOUNTS',
  arrivalAccountListFile: 'LIFECYCLE_ARRIVAL_ACCOUNT_LIST_FILE',
  trialPageUrl: 'LIFECYCLE_TRIAL_PAGE_URL',
  demoBindingsFile: 'LIFECYCLE_DEMO_BINDINGS_FILE',
  breakGlassPublicKeyFile: 'LIFECYCLE_BREAK_GLASS_PUBLIC_KEY_FILE',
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
  /** Where the held demos are written for the promotion controller. Absent: nothing is written. */
  readonly demoBindingsFile?: string;
  /**
   * The public half of the break-glass key, read by the caller. Absent: every
   * demo's description says `disabled`. Named but unusable: the start is refused.
   */
  readonly breakGlassPublicKeyFile?: string;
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
  /**
   * Which real prospect addresses get their trial mail. Undefined means nobody:
   * the worker then passes no real mail path, and a real address is refused.
   */
  readonly arrivalAccepts: ((address: string) => boolean) | undefined;
  /** The "Your trial" page the trial mail points at. Set whenever `arrivalAccepts` is. */
  readonly trialPageUrl: string | undefined;
  /**
   * Whose trial site may store pictures without the verdict check: the
   * same sealed list as `arrivalAccepts`, and only when that list is what is set
   * (`listed`). `everyone` never gives it. Undefined means nobody.
   */
  readonly trustedPicturesAccepts: ((address: string) => boolean) | undefined;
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

/**
 * The trial page address, with the same rules as demo-gate's trial page setting:
 * https, no user name, password, query, fragment, space or control character.
 */
function trialPageUrlOf(value: string | undefined): string | undefined {
  if (!present(value)) return undefined;
  if ([...value].some((char) => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f)) {
    return undefined;
  }
  if (value.includes('?') || value.includes('#')) return undefined;
  try {
    const url = new URL(value);
    const plain = url.protocol === 'https:' && url.username === '' && url.password === '';
    return plain ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whose trial mail may go to a real prospect address, and the page it points at.
 * Each problem adds its variable's name to `bad`, never a value or a path. Nothing
 * set means nobody and no page, exactly as before the variables existed.
 */
function arrivalRulesOf(
  env: Env,
  read: FileReader,
  bad: string[]
): {
  readonly accepts: ((address: string) => boolean) | undefined;
  readonly trialPageUrl: string | undefined;
} {
  const names = LIFECYCLE_VARIABLES;
  const who = env[names.arrivalAccounts] ?? '';
  const trialPageUrl = trialPageUrlOf(env[names.trialPageUrl]);
  if (present(env[names.trialPageUrl]) && trialPageUrl === undefined) {
    bad.push(names.trialPageUrl);
  }
  if (who === '') return { accepts: undefined, trialPageUrl };
  if (who !== 'listed' && who !== 'everyone') {
    bad.push(names.arrivalAccounts);
    return { accepts: undefined, trialPageUrl };
  }
  if (trialPageUrl === undefined) bad.push(names.trialPageUrl);
  const rule = { who: names.arrivalAccounts, listFile: names.arrivalAccountListFile };
  if (who === 'everyone') return { accepts: parseAcceptance(env, read, rule), trialPageUrl };
  if (pathOf(env[names.arrivalAccountListFile]) === undefined) {
    bad.push(names.arrivalAccountListFile);
    return { accepts: undefined, trialPageUrl };
  }
  try {
    return { accepts: parseAcceptance(env, read, rule), trialPageUrl };
  } catch {
    // The read error can carry a path: only the variable's name is kept.
    bad.push(names.arrivalAccountListFile);
    return { accepts: undefined, trialPageUrl };
  }
}

function arrivalAcceptsOf(
  accepts: ((address: string) => boolean) | undefined
): ((address: string) => boolean) | undefined {
  if (accepts === undefined) return undefined;
  return (address) => listedAccepts(address.trim().toLowerCase(), accepts);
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
  const arrival = arrivalRulesOf(env, read, bad);
  const breakGlassPublicKeyFile = present(env[names.breakGlassPublicKeyFile])
    ? pathOf(env[names.breakGlassPublicKeyFile])
    : undefined;
  if (present(env[names.breakGlassPublicKeyFile]) && breakGlassPublicKeyFile === undefined) {
    bad.push(names.breakGlassPublicKeyFile);
  }
  const demoBindingsFile = present(env[names.demoBindingsFile])
    ? pathOf(env[names.demoBindingsFile])
    : undefined;
  if (present(env[names.demoBindingsFile]) && demoBindingsFile === undefined) {
    bad.push(names.demoBindingsFile);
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
    ...(demoBindingsFile !== undefined && { demoBindingsFile }),
    ...(breakGlassPublicKeyFile !== undefined && { breakGlassPublicKeyFile }),
    brokerUrl,
    brokerKeyFile,
    estateFile,
    sinkDir,
    stateDir,
    slots,
    ownerEmail,
    smtp: { host, port, security: 'STARTTLS', user, password, sender },
    // The broker passes a lower-case address already; lower-casing here as well keeps
    // the comparison case-blind whatever calls it. The same rule as the front door's entry:
    // a listed address that signs in under its derived sign-up address is mailed at it.
    arrivalAccepts: arrivalAcceptsOf(arrival.accepts),
    trialPageUrl: arrival.trialPageUrl,
    // The approved list and nothing else: `everyone` admits any address to trial mail,
    // so it never reaches here. Unset, empty or unreadable gives nobody. The same derived
    // sign-up rule as arrival mail, so a listed owner's trial keeps its pictures under that address.
    trustedPicturesAccepts:
      env[names.arrivalAccounts] !== 'listed' ? undefined : arrivalAcceptsOf(arrival.accepts),
  };
}

/** The settings the stop pass reads: the database login, the broker and its signing key. Nothing else. */
export interface StopConfig {
  /** The provisioner login's connection URL, read from its file. A secret: never log it. */
  readonly databaseUrl: string;
  readonly brokerUrl: string;
  /** Path of the 32 raw bytes of the broker signing key. The caller reads it. */
  readonly brokerKeyFile: string;
}

/**
 * The stop pass's settings from its environment, with the same names, validation
 * and error as `loadLifecycleConfig`. It asks for no mail, owner or estate setting,
 * so a stop is never held up by a mail credential it does not send with.
 *
 * @throws LifecycleConfigError
 */
export function loadStopConfig(env: Env, read: FileReader = readText): StopConfig {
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

  if (
    bad.length > 0 ||
    databaseUrl === undefined ||
    brokerUrl === undefined ||
    brokerKeyFile === undefined
  ) {
    throw new LifecycleConfigError([...new Set(bad)]);
  }
  return { databaseUrl, brokerUrl, brokerKeyFile };
}
