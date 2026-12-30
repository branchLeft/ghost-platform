/**
 * Installs one signed bespoke theme version on the one site that owns it. Every install asks the
 * ownership guard first, so a site that does not own the theme is refused before the port is
 * touched. The port is the only way bytes reach a site: the Ghost Admin API adapter that implements
 * it is not part of this step.
 */
import { assertBespokeThemeDelivery, type BespokeThemeOwner } from './bespokeThemeGuard.js';

/** Uploads a signed theme zip to one site, through that site's Ghost Admin API. */
export interface ThemeInstallPort {
  uploadTheme(targetTenantId: string, themeId: string, signedZip: Uint8Array): Promise<void>;
}

/** Throws `BespokeThemeRefusedError` before any upload when `targetTenantId` does not own the theme. */
export async function installBespokeTheme(
  theme: BespokeThemeOwner,
  targetTenantId: string,
  signedZip: Uint8Array,
  port: ThemeInstallPort
): Promise<void> {
  assertBespokeThemeDelivery(theme, targetTenantId);
  await port.uploadTheme(targetTenantId, theme.themeId, signedZip);
}
