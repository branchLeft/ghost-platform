/**
 * What the health collector's native program asks the console container for,
 * once per run: which tenants the portal places on a host, and where. It is
 * the placement record read out, so the program is told no tenant by anyone.
 *
 *   {"tenants":[{"tenant":"<slug>","host":"<host>","slot":<n>}]}
 *
 * It names a tenant by its slug, a host by its short name and a slot by its
 * number, and carries nothing else: no id, no address, no setting. The program
 * turns host and slot into the sidecar addresses it dials; the portal holds no
 * address.
 */
export interface PlacedTenant {
  readonly slug: string;
  readonly host: string;
  readonly slot: number;
}

/** The two things this read needs of the owner's database layer. */
export interface PlacementSource {
  listPlacedTenants(): Promise<readonly PlacedTenant[]>;
}

/** The text the program reads, one line of JSON with a newline. */
export async function renderHealthTargets(source: PlacementSource): Promise<string> {
  const placed = await source.listPlacedTenants();
  const tenants = placed.map((entry) => ({
    tenant: entry.slug,
    host: entry.host,
    slot: entry.slot,
  }));
  return `${JSON.stringify({ tenants })}\n`;
}
