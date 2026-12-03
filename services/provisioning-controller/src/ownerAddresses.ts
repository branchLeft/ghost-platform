import { PermanentStepError } from './errors.js';
import type { StepRequest } from './executePorts.js';
import { defaultOwners, privateFileRules, readInputJson } from './fileTenantEntryInputs.js';
import { TrustedFileError } from './trustedFile.js';

/**
 * Where the Ghost owner's address comes from for a tenant that is not pinned in the secrets file.
 * The address is a person's, so it is never typed at a run and never a host input per tenant: the
 * approval record carries it, and a writer that follows approvals puts it, with the tenant's id, in
 * the owners file. The controller reads it when the secrets step is about to be sent and keeps it
 * nowhere.
 *
 * - **Shape.** `{ "owners": [ { "tenantId", "address" } ] }`, exactly those two fields in each entry.
 *   A tenant appears once. The address is one plain address: no name, list, comment or line break.
 * - **Trust.** The file is read with the secrets file's rules: a regular file, not a link, owned by
 *   root or the controller's own user, with no group or other write and no other read, and not
 *   larger than `MAX_INPUT_BYTES`. It is read in full at each use.
 * - **Which tenant.** The plan's step key is `TENANT/STEP`, made from the register and never typed,
 *   so the tenant is the key without its step; the plan's inputs and their digests are not changed.
 * - **No value in a message.** An error names the file, the slot and the field; never an address
 *   and never the parser's own message.
 */

export interface OwnerAddresses {
  /** The address recorded for the step's tenant, or undefined when nothing is recorded for it. */
  find(request: StepRequest): Promise<string | undefined>;
}

// One plain address, the same shape the host role accepts for the estate's own owner address.
const PLAIN_ADDRESS =
  /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The tenant a step belongs to: its key is `TENANT/STEP`. */
function tenantOf(request: StepRequest): string {
  const suffix = `/${request.id}`;
  const tenant = request.key.endsWith(suffix) ? request.key.slice(0, -suffix.length) : '';
  if (tenant === '') throw new PermanentStepError(`step ${request.id} has no tenant to act for`);
  return tenant;
}

export class FileOwnerAddresses implements OwnerAddresses {
  constructor(
    private readonly path: string,
    private readonly owners: readonly number[] = defaultOwners()
  ) {}

  async find(request: StepRequest): Promise<string | undefined> {
    const tenant = tenantOf(request);
    const doc = await readInputJson(this.path, privateFileRules(this.owners));
    const entries = isRecord(doc) ? doc['owners'] : undefined;
    if (!Array.isArray(entries)) throw new TrustedFileError(this.path, 'it has no "owners" list');
    // Every entry is checked, whichever tenant it names: a fault anywhere refuses the whole file.
    const seen = new Set<string>();
    let found: string | undefined;
    for (const entry of entries as readonly unknown[]) {
      if (
        !isRecord(entry) ||
        Object.keys(entry).length !== 2 ||
        typeof entry['tenantId'] !== 'string' ||
        entry['tenantId'] === '' ||
        typeof entry['address'] !== 'string'
      ) {
        throw new TrustedFileError(this.path, 'an entry in it is malformed');
      }
      if (seen.has(entry['tenantId']))
        throw new TrustedFileError(this.path, 'a tenant appears twice');
      seen.add(entry['tenantId']);
      if (!PLAIN_ADDRESS.test(entry['address'])) {
        throw new TrustedFileError(
          this.path,
          'an entry in it has an address that is not one plain address'
        );
      }
      if (entry['tenantId'] === tenant) found = entry['address'];
    }
    return found;
  }
}
