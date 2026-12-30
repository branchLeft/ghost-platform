import { describe, expect, it } from 'vitest';
import { BespokeThemeRefusedError } from '../../src/bespokeThemeGuard.js';
import { installBespokeTheme, type ThemeInstallPort } from '../../src/bespokeThemeInstall.js';

const theme = { themeId: 'branchleft-blog-theme', ownerTenantId: 'tenant-a' };
const zip = new Uint8Array([1, 2, 3]);

function recordingPort(): ThemeInstallPort & {
  calls: Array<{ targetTenantId: string; themeId: string; signedZip: Uint8Array }>;
} {
  const calls: Array<{ targetTenantId: string; themeId: string; signedZip: Uint8Array }> = [];
  return {
    calls,
    async uploadTheme(targetTenantId, themeId, signedZip) {
      calls.push({ targetTenantId, themeId, signedZip });
    },
  };
}

describe('bespoke theme install', () => {
  it('uploads the signed version to the owning site', async () => {
    const port = recordingPort();
    await installBespokeTheme(theme, 'tenant-a', zip, port);
    expect(port.calls).toEqual([
      { targetTenantId: 'tenant-a', themeId: theme.themeId, signedZip: zip },
    ]);
  });

  it('refuses a second site before any upload', async () => {
    const port = recordingPort();
    await expect(installBespokeTheme(theme, 'tenant-b', zip, port)).rejects.toBeInstanceOf(
      BespokeThemeRefusedError
    );
    expect(port.calls).toEqual([]);
  });

  it('refuses a theme with no recorded owner before any upload', async () => {
    const port = recordingPort();
    const unowned = { themeId: 'x', ownerTenantId: '' };
    await expect(installBespokeTheme(unowned, 'tenant-a', zip, port)).rejects.toBeInstanceOf(
      BespokeThemeRefusedError
    );
    expect(port.calls).toEqual([]);
  });
});
