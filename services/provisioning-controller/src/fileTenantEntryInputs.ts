import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { PermanentStepError } from './errors.js';
import type { StepRequest } from './executePorts.js';
import type {
  EntryClaim,
  OwnerParameters,
  StackParameters,
  StackSize,
  TenantEntryInputs,
} from './tenantEntryHost.js';
import type { SlotKeys } from './slotKeys.js';
import { TrustedFileError } from './trustedFile.js';

/**
 * The deployment adapter behind `TenantEntryInputs`: the secrets template and literals, the stack
 * parameters (each read from a file the controller host is given) and the deploy key's public half
 * (made by the controller, read from its slot keys). The paths come from the `sshEntry.inputs`
 * configuration and have no default.
 *
 * - **Trusted files.** Each is opened without following a link, and refused unless it is a regular
 *   file, owned by root or by the user the controller runs as, writable by that owner alone
 *   (no group or other write), and not larger than `MAX_INPUT_BYTES`. The secrets file is also
 *   refused if anyone outside the owner and its group can read it.
 * - **Read when needed, kept never.** A file is read in full each time a verb needs it, so a
 *   change on the host is seen at the next step and no value stays in memory between calls.
 * - **No value in a message.** An error names the file's path, the slot and the field; never
 *   anything the file held, and not the parser's own message, which can quote it.
 *
 * Each file is one JSON object keyed by the slot name:
 *
 * - `secretsFile`: `{ "template": TEXT, "literals": { SLOT: { NAME: VALUE } } }`. The template names
 *   keys and holds no value. Literals are values that are not secrets (the owner's address); the
 *   controller makes every secret itself (`GeneratedTenantEntryInputs`), and refuses a literal for one.
 * - `stackFile`: `{ SLOT: { "size", "mail", "environment", "owner"? } }`. `owner` is `{ "name",
 *   "siteTitle", "colour"? }`, read by the owner step alone; its site address is `environment.url`.
 *   No email address is held there (README, "The owner").
 */

export interface TenantEntryFiles {
  readonly secretsFile: string;
  readonly stackFile: string;
  /** The owners file, read by `FileOwnerAddresses` (`ownerAddresses.ts`), not here. */
  readonly ownersFile?: string;
}

export const MAX_INPUT_BYTES = 1_048_576;

const GROUP_OR_OTHER_WRITE = 0o022;
const OTHER_ACCESS = 0o007;
const SIZES: readonly string[] = ['small', 'standard', 'large'];

/** Who may own an input file: root, or the user the controller runs as. */
export function defaultOwners(): readonly number[] {
  const self = process.getuid?.();
  return self === undefined || self === 0 ? [0] : [0, self];
}

export interface Rules {
  /** Mode bits that must all be clear. */
  readonly forbidden: number;
  readonly owners: readonly number[];
}

/** The rules for a file only its owner and the owner's group may read, and only the owner may write. */
export function privateFileRules(owners: readonly number[]): Rules {
  return { forbidden: GROUP_OR_OTHER_WRITE | OTHER_ACCESS, owners };
}

/** Reads one input file as JSON under the rules above; the content is never put in an error. */
export async function readInputJson(path: string, rules: Rules): Promise<unknown> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    // O_NONBLOCK: a FIFO planted at the path would otherwise hold this open until a writer came, before the regular-file check could refuse it. It changes nothing for a regular file.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw new TrustedFileError(
      path,
      code === 'ELOOP' ? 'it is a symbolic link' : 'it cannot be opened'
    );
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new TrustedFileError(path, 'it is not a regular file');
    if (!rules.owners.includes(info.uid)) {
      throw new TrustedFileError(path, 'it belongs to a user that may not own it');
    }
    if ((info.mode & rules.forbidden) !== 0) {
      throw new TrustedFileError(path, 'its mode lets other users read or write it');
    }
    if (info.size > MAX_INPUT_BYTES) throw new TrustedFileError(path, 'it is too large');
    const text = await file.readFile('utf8');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TrustedFileError(path, 'it is not JSON');
    }
  } finally {
    await file.close();
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function slotOf(request: StepRequest): string {
  const slot = request.inputs['slot'];
  if (typeof slot !== 'string' || slot === '') {
    throw new PermanentStepError(`step ${request.id} has no slot to act on`);
  }
  return slot;
}

function entryFor(path: string, doc: unknown, slot: string, where: string): unknown {
  if (!isRecord(doc)) throw new TrustedFileError(path, 'it is not a JSON object');
  const container = where === '' ? doc : doc[where];
  if (!isRecord(container)) throw new TrustedFileError(path, `it has no "${where}" object`);
  if (!Object.hasOwn(container, slot)) {
    throw new PermanentStepError(`${path} has no entry for slot ${slot}`);
  }
  return container[slot];
}

export class FileTenantEntryInputs implements TenantEntryInputs {
  constructor(
    private readonly files: TenantEntryFiles,
    private readonly slotKeys: Pick<SlotKeys, 'publicKey'>,
    private readonly owners: readonly number[] = defaultOwners()
  ) {}

  async secrets(
    request: StepRequest
  ): Promise<{ readonly template: string; readonly values: Readonly<Record<string, string>> }> {
    const slot = slotOf(request);
    const path = this.files.secretsFile;
    const doc = await readInputJson(path, privateFileRules(this.owners));
    if (!isRecord(doc) || typeof doc['template'] !== 'string' || doc['template'] === '') {
      throw new TrustedFileError(path, 'it has no "template" text');
    }
    if (doc['values'] !== undefined) {
      throw new TrustedFileError(
        path,
        'it has a "values" section, which the controller no longer reads'
      );
    }
    // Literals are optional: a template with no literal key needs none.
    const container = doc['literals'];
    if (container !== undefined && !isRecord(container)) {
      throw new TrustedFileError(path, 'it has no "literals" object');
    }
    const raw = container !== undefined && Object.hasOwn(container, slot) ? container[slot] : {};
    if (!isRecord(raw))
      throw new TrustedFileError(path, `the literals for slot ${slot} are not an object`);
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value !== 'string') {
        throw new TrustedFileError(path, `a value for slot ${slot} is not text`);
      }
      values[name] = value;
    }
    return { template: doc['template'], values };
  }

  async stack(request: StepRequest, _claim: EntryClaim): Promise<StackParameters> {
    const slot = slotOf(request);
    const path = this.files.stackFile;
    const doc = await readInputJson(path, { forbidden: GROUP_OR_OTHER_WRITE, owners: this.owners });
    const raw = entryFor(path, doc, slot, '');
    const problem = (field: string): TrustedFileError =>
      new TrustedFileError(path, `the stack for slot ${slot} has a bad ${field}`);
    if (!isRecord(raw)) throw problem('shape');
    const extra = Object.keys(raw).filter(
      (k) => !['size', 'mail', 'environment', 'owner'].includes(k)
    );
    if (extra.length > 0) throw problem(`key (${extra.join(', ')})`);
    const { size, mail, environment } = raw;
    if (typeof size !== 'string' || !SIZES.includes(size)) throw problem('size');
    if (typeof mail !== 'boolean') throw problem('mail');
    if (!isRecord(environment)) throw problem('environment');
    for (const value of Object.values(environment)) {
      const reference =
        isRecord(value) && Object.keys(value).length === 1 && typeof value['secret'] === 'string';
      const literal = ['string', 'number', 'boolean'].includes(typeof value);
      if (!reference && !literal) throw problem('environment value');
    }
    // Ghost's set-up route sends its own welcome email unless this is false, and the platform sets
    // the owner's password. Held here for every file-built tenant, as stackFromRow holds it for the
    // database source, so a stack file cannot switch the welcome mail back on.
    if ('sendWelcomeEmail' in environment)
      throw problem('environment (sendWelcomeEmail is the platform’s)');
    const held = { ...environment, sendWelcomeEmail: false };
    return { size: size as StackSize, mail, environment: held } as StackParameters;
  }

  async owner(request: StepRequest): Promise<OwnerParameters> {
    const slot = slotOf(request);
    const path = this.files.stackFile;
    const doc = await readInputJson(path, { forbidden: GROUP_OR_OTHER_WRITE, owners: this.owners });
    const raw = entryFor(path, doc, slot, '');
    const problem = (field: string): TrustedFileError =>
      new TrustedFileError(path, `the owner for slot ${slot} has a bad ${field}`);
    if (!isRecord(raw) || !isRecord(raw['owner'])) throw problem('shape');
    const given = raw['owner'];
    const extra = Object.keys(given).filter((k) => !['name', 'siteTitle', 'colour'].includes(k));
    if (extra.length > 0) throw problem(`key (${extra.join(', ')})`);
    const { name, siteTitle } = given;
    const colour = given['colour'] ?? 'a';
    if (typeof name !== 'string') throw problem('name');
    if (typeof siteTitle !== 'string') throw problem('siteTitle');
    if (colour !== 'a' && colour !== 'b') throw problem('colour');
    // The address Ghost is configured with. A reference to a secret is not an address.
    const environment = raw['environment'];
    const siteUrl = isRecord(environment) ? environment['url'] : undefined;
    if (typeof siteUrl !== 'string') throw problem('site address (environment.url)');
    return { colour, name, siteUrl, siteTitle };
  }

  async deployKey(request: StepRequest): Promise<string> {
    return this.slotKeys.publicKey(slotOf(request));
  }
}
