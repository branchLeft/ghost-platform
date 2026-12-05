/**
 * What the health collector's native program asks the console container for,
 * once per run: which tenants the portal places on a host, and where. It is
 * the placement record read out, so the program is told no tenant by anyone.
 *
 *   {"tenants":[{"tenant":"<slug>","host":"<host>","port":<n>}]}
 *
 * It names a tenant by its slug, a host by its short name and the first of the
 * three ports its app host claimed for it (colour a there, colour b one above,
 * the health port two above), and carries nothing else: no id, no slot, no
 * address, no setting. The program turns host and port into the health checks it
 * asks; the portal holds no address.
 */
export interface PlacedTenant {
  readonly slug: string;
  readonly host: string;
  readonly port: number;
}

/** The one thing this read needs of the owner's database layer. */
export interface PlacementSource {
  listPlacedTenants(): Promise<readonly PlacedTenant[]>;
}

/** The text the program reads, one line of JSON with a newline. */
export async function renderHealthTargets(source: PlacementSource): Promise<string> {
  const placed = await source.listPlacedTenants();
  const tenants = placed.map((entry) => ({
    tenant: entry.slug,
    host: entry.host,
    port: entry.port,
  }));
  return `${JSON.stringify({ tenants })}\n`;
}
