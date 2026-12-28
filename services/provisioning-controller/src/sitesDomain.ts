/**
 * The zone a real tenant without a domain of its own is given an address in: the tenant's name
 * under it, `<tenant name>.sites.publicpress.co.uk`. Kept in its own module so the register reader and
 * the plan both read it from one place, without the plan importing the database reader.
 */
export const SITES_DOMAIN = 'sites.publicpress.co.uk';
