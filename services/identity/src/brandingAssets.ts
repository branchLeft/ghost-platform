import { readFileSync } from 'node:fs';
import { BRANDING } from './desired.js';
import type { BrandingAssets } from './desired.js';
import { ConfigError } from './errors.js';

/** The branding files, read from the service's `assets` directory, which sits
 * beside `dist/` in the built service. A missing file is refused before
 * anything is changed. The bytes are read here, not by the reconciler, so the
 * reconciler never touches the disk. */
export function readBrandingAssets(
  directory: URL = new URL('../assets/', import.meta.url)
): BrandingAssets {
  const read = (name: string): Uint8Array => {
    try {
      return readFileSync(new URL(name, directory));
    } catch {
      throw new ConfigError([
        `the branding file ${name} cannot be read from the service's assets directory`,
      ]);
    }
  };
  return { logo: read(BRANDING.logoFile), font: read(BRANDING.fontFile) };
}
