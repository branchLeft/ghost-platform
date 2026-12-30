import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { installMocks } from './test/harness';
import { TEST_ZONES, tenantZeroEquivalent } from './test/fixtures';
import type { GhostTenant as GhostTenantClass } from './index';

/**
 * The component's own picture-switch call: GhostTenant reads
 * STORAGE_GATEWAY_PICTURE_CHECK and refuses an ungated site before rendering.
 * Removing the call in index.ts turns the refusal tests red.
 */

let GhostTenant: typeof GhostTenantClass;

beforeAll(async () => {
  installMocks();
  ({ GhostTenant } = await import('./index.js'));
});

afterEach(() => {
  delete process.env['STORAGE_GATEWAY_PICTURE_CHECK'];
});

describe('GhostTenant refuses an ungated site while the image check is off', () => {
  it('throws for an ungated non-blog site when the variable is unset', () => {
    delete process.env['STORAGE_GATEWAY_PICTURE_CHECK'];
    expect(
      () =>
        new GhostTenant('ungated-unset', { descriptor: tenantZeroEquivalent(), zones: TEST_ZONES })
    ).toThrow(/passphrase gate/);
  });

  it('throws for an ungated non-blog site when the variable is false', () => {
    process.env['STORAGE_GATEWAY_PICTURE_CHECK'] = 'false';
    expect(
      () =>
        new GhostTenant('ungated-false', { descriptor: tenantZeroEquivalent(), zones: TEST_ZONES })
    ).toThrow(/passphrase gate/);
  });

  it('constructs the same site once the variable is true', () => {
    process.env['STORAGE_GATEWAY_PICTURE_CHECK'] = 'true';
    expect(
      () => new GhostTenant('ungated-on', { descriptor: tenantZeroEquivalent(), zones: TEST_ZONES })
    ).not.toThrow();
  });

  it('refuses a garbled switch value before rendering', () => {
    process.env['STORAGE_GATEWAY_PICTURE_CHECK'] = 'yes';
    expect(
      () => new GhostTenant('garbled', { descriptor: tenantZeroEquivalent(), zones: TEST_ZONES })
    ).toThrow(/must be true or false/);
  });
});
