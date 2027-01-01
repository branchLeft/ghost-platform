import { PermanentStepError } from './errors.js';
import { databaseNameOf } from './dbEntryHost.js';
import type { StepRequest } from './executePorts.js';
import { BULK_API_KEY_SECRET, keyNamesOf, stackFromRow, type StackFacts } from './stackFromRow.js';
import { tenantOf } from './ownerAddresses.js';
import type { RegisterEntry, TenantRegisterReader } from './ports.js';
import type { CustomerStack } from './runConfig.js';
import type {
  EntryClaim,
  OwnerParameters,
  StackParameters,
  TenantEntryInputs,
} from './tenantEntryHost.js';

/**
 * The tenant entry inputs when the register comes from the portal database. The secrets, the deploy
 * key and the delivery notice stay with the file-based inputs they always came from. The stack and
 * the owner are built from the tenant's own register row, and from the `customerStack` facts the
 * configuration names for what the row does not hold, so each customer gets its own database,
 * address and tenant label.
 *
 * Every refusal is a `PermanentStepError` that names the fields, never a value: nothing is sent to a
 * host for a row that cannot build its stack.
 */
export class RegisterTenantEntryInputs implements TenantEntryInputs {
  constructor(
    private readonly files: TenantEntryInputs,
    private readonly register: TenantRegisterReader,
    private readonly customer: CustomerStack
  ) {}

  /** The base template, with the storage pair the row's media uses in it and the other pair out. */
  async secrets(request: StepRequest): ReturnType<TenantEntryInputs['secrets']> {
    const base = await this.files.secrets(request);
    const row = await this.rowFor(request);
    return { template: templateFor(base.template, row), values: base.values };
  }

  deployKey(request: StepRequest): Promise<string> {
    return this.files.deployKey(request);
  }

  async delivered(request: StepRequest): Promise<void> {
    await this.files.delivered?.(request);
  }

  async stack(request: StepRequest, _claim: EntryClaim): Promise<StackParameters> {
    const row = await this.rowFor(request);
    const siteUrl = siteUrlOf(request, row);
    const mailHost = siteUrl.slice('https://'.length);
    const database = databaseNameOf(row.appHostSlot);
    const facts: StackFacts = {
      size: this.customer.size,
      siteUrl,
      databaseHost: this.customer.databaseHost,
      databasePort: this.customer.databasePort,
      databaseName: database,
      databaseUser: database,
      s3Region: this.customer.s3Region,
      s3Endpoint: this.customer.s3Endpoint,
      gatewayAddress: this.customer.gatewayAddress,
      gatewayRegion: this.customer.gatewayRegion,
      mediaAddress: this.customer.mediaAddress,
      mailFrom: `hello@${mailHost}`,
    };
    const built = stackFromRow(row, facts);
    if (!built.ok) {
      const named = built.refusals.map((r) => `${r.field} (${r.reason})`).join('; ');
      throw new PermanentStepError(
        `${request.id}: the register row cannot build the stack: ${named}`
      );
    }
    return built.entry;
  }

  async owner(request: StepRequest): Promise<OwnerParameters> {
    const row = await this.rowFor(request);
    const siteUrl = siteUrlOf(request, row);
    if (row.slug === undefined || row.slug === '') {
      throw new PermanentStepError(
        `${request.id}: the register row holds no slug to name the site`
      );
    }
    // The title is the publication name from the sign-up form, never a stand-in such as the slug.
    // A promoted trial's register row holds no publication name, and the controller cannot read it
    // from the trial: it is titled with the slug until the promotion writes it (see the README).
    if (row.fromTrial === true) {
      return {
        colour: 'a',
        name: row.slug,
        siteUrl,
        siteTitle: row.slug,
        ...(row.tagline !== undefined && { tagline: row.tagline }),
      };
    }
    if (row.publicationName === undefined || row.publicationName === '') {
      throw new PermanentStepError(
        `${request.id}: the register row holds no publication name to title the site`
      );
    }
    return {
      colour: 'a',
      name: row.slug,
      siteUrl,
      siteTitle: row.publicationName,
      ...(row.tagline !== undefined && { tagline: row.tagline }),
    };
  }

  /** The tenant's row, for a step whose slot the row must place: refused by name when it does not. */
  private async rowFor(request: StepRequest): Promise<RegisterEntry> {
    const row = await this.register.read(tenantOf(request));
    if (row === undefined) {
      throw new PermanentStepError(`${request.id}: no register row for the tenant`);
    }
    if (request.inputs['slot'] !== row.appHostSlot) {
      throw new PermanentStepError(
        `${request.id}: the register row's slot is not the slot the step acts on`
      );
    }
    return row;
  }
}

/** The two storage key pairs a template can name, and the bulk key a mail-on row needs. */
const STORAGE_KEY_NAMES: readonly string[] = [
  'GHOST_S3_ACCESS_KEY_ID',
  'GHOST_S3_SECRET_ACCESS_KEY',
  'GHOST_STORAGE_GATEWAY_KEY_ID',
  'GHOST_STORAGE_GATEWAY_SECRET',
];

/**
 * The base template, with the row's own storage pair in it and the other pair out. A mail-on row
 * also names the bulk key. A row whose media mode this builder does not build keeps the template.
 */
export function templateFor(
  template: string,
  row: Pick<RegisterEntry, 'mediaMode' | 'mail'>
): string {
  const keys = row.mediaMode === undefined ? undefined : keyNamesOf(row.mediaMode);
  if (keys === undefined) return template;
  const wanted = [keys.keyId, keys.secret, ...(row.mail === true ? [BULK_API_KEY_SECRET] : [])];
  const lines = template.split('\n').filter((line) => {
    const name = line.split('=')[0] ?? '';
    return !STORAGE_KEY_NAMES.includes(name) || wanted.includes(name);
  });
  const named = new Set(lines.map((line) => line.split('=')[0]));
  for (const name of wanted) {
    if (!named.has(name)) lines.push(`${name}=`);
  }
  return `${lines.filter((line) => line !== '').join('\n')}\n`;
}

/** The site's address: `https://` and the row's one host name. A row with none or several is refused by name. */
function siteUrlOf(request: StepRequest, row: RegisterEntry): string {
  if (row.hostnames.length !== 1) {
    throw new PermanentStepError(
      `${request.id}: the register row must hold exactly one host name (it holds ${String(row.hostnames.length)})`
    );
  }
  return `https://${row.hostnames[0] ?? ''}`;
}
