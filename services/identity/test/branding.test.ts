import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { BRANDING, desiredState } from '../src/desired.js';
import { ConfigError } from '../src/errors.js';
import { ZitadelApiError } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import type { Action } from '../src/reconcile.js';
import { ASSETS, FakeZitadel, HOSTNAMES } from './fakes.js';

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: [] }));
const branding = (actions: readonly Action[]) => actions.find((a) => a.kind === 'branding');

describe('log-in branding', () => {
  it('declares the agreed values: light only, no watermark, the three colours', () => {
    expect(BRANDING).toEqual({
      primaryColor: '#3255a4',
      backgroundColor: '#fafaf7',
      fontColor: '#000000',
      themeMode: 'THEME_MODE_LIGHT',
      disableWatermark: true,
      logoFile: 'wordmark.svg',
      fontFile: 'jost.woff2',
    });
    expect(desired().branding).toEqual(BRANDING);
  });

  it('is updated on the first run and unchanged on the second, which writes nothing', async () => {
    const fake = new FakeZitadel();
    expect(branding((await reconcile(fake, desired(), {}, ASSETS)).actions)?.status).toBe(
      'updated'
    );
    expect(fake.activeLabel.primaryColor).toBe('#3255a4');
    expect(fake.activeLabel.themeMode).toBe('THEME_MODE_LIGHT');
    expect(fake.activeLabel.disableWatermark).toBe(true);
    const writes = fake.writes;
    const second = await reconcile(fake, desired(), {}, ASSETS);
    expect(branding(second.actions)?.status).toBe('unchanged');
    expect(fake.writes).toBe(writes);
  });

  it('repairs one wrong colour and leaves the other values as they are', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    fake.activeLabel = { ...fake.activeLabel, primaryColor: '#123456' };
    const result = await reconcile(fake, desired(), {}, ASSETS);
    expect(branding(result.actions)?.status).toBe('updated');
    expect(fake.activeLabel.primaryColor).toBe('#3255a4');
    expect(fake.activeLabel.backgroundColor).toBe('#fafaf7');
    expect(fake.activeLabel.fontColor).toBe('#000000');
  });

  it('leaves the login-name suffix and the warning and dark colours as the instance has them', async () => {
    const fake = new FakeZitadel();
    fake.activeLabel = {
      ...fake.activeLabel,
      hideLoginNameSuffix: true,
      warnColor: '#aa0000',
      primaryColorDark: '#0000aa',
    };
    await reconcile(fake, desired(), {}, ASSETS);
    expect(fake.activeLabel.hideLoginNameSuffix).toBe(true);
    expect(fake.activeLabel.warnColor).toBe('#aa0000');
    expect(fake.activeLabel.primaryColorDark).toBe('#0000aa');
  });

  it('compares the served logo by its bytes, so a different logo is repaired', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    fake.served.set(fake.activeLabel.logoUrl, new TextEncoder().encode('<svg>other</svg>'));
    const result = await reconcile(fake, desired(), {}, ASSETS);
    expect(branding(result.actions)?.status).toBe('updated');
    expect(fake.served.get(fake.activeLabel.logoUrl)).toEqual(ASSETS.logo);
  });

  it('treats a missing font as a difference', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    fake.activeLabel = { ...fake.activeLabel, fontUrl: '' };
    expect(branding((await reconcile(fake, desired(), {}, ASSETS)).actions)?.status).toBe(
      'updated'
    );
  });

  it('is an error, not a success, when activation fails', async () => {
    class RefusesActivate extends FakeZitadel {
      override async activateLabelPolicy(): Promise<void> {
        throw new ZitadelApiError(500, '/admin/v1/policies/label/_activate');
      }
    }
    const fake = new RefusesActivate();
    await expect(reconcile(fake, desired(), {}, ASSETS)).rejects.toBeInstanceOf(ZitadelApiError);
    expect(fake.activeLabel.primaryColor).toBe('#5469d4');
  });

  it('finishes a retry after a failed asset upload, when the draft already holds the values', async () => {
    class UploadFailsOnce extends FakeZitadel {
      private failed = false;
      override async uploadLabelAsset(kind: 'logo' | 'font', file: Uint8Array): Promise<void> {
        if (!this.failed) {
          this.failed = true;
          throw new ZitadelApiError(500, '/assets/v1/instance/policy/label/logo');
        }
        return super.uploadLabelAsset(kind, file);
      }
    }
    const fake = new UploadFailsOnce();
    await expect(reconcile(fake, desired(), {}, ASSETS)).rejects.toBeInstanceOf(ZitadelApiError);
    const retry = await reconcile(fake, desired(), {}, ASSETS);
    expect(branding(retry.actions)?.status).toBe('updated');
    expect(fake.served.get(fake.activeLabel.logoUrl)).toEqual(ASSETS.logo);
    expect(fake.activeLabel.primaryColor).toBe('#3255a4');
  });

  it('lets a failure other than the unchanged refusal from the values write stop the run', async () => {
    class ValuesWriteBroken extends FakeZitadel {
      override async updateLabelPolicy(): Promise<void> {
        throw new ZitadelApiError(500, '/admin/v1/policies/label');
      }
    }
    await expect(reconcile(new ValuesWriteBroken(), desired(), {}, ASSETS)).rejects.toBeInstanceOf(
      ZitadelApiError
    );
  });

  it('refuses branding without its assets, and assets without branding', async () => {
    await expect(reconcile(new FakeZitadel(), desired())).rejects.toThrow(
      /no branding assets were supplied/
    );
    const bare = { ...desired(), branding: undefined };
    await expect(reconcile(new FakeZitadel(), bare, {}, ASSETS)).rejects.toBeInstanceOf(
      ConfigError
    );
  });
});
