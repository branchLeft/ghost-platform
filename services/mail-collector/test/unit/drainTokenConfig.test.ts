import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const BASE_ENV = {
  COLLECTOR_DESCRIPTOR_DIR: '/tmp/descriptors',
  COLLECTOR_SMTP_HOST: 'mx1.example.internal',
  COLLECTOR_SMTP_USER: 'collector',
  COLLECTOR_SMTP_PASS: 'secret',
  COLLECTOR_HEARTBEAT_URL: 'https://heartbeat.example/ping',
};

describe('loadConfig drain token settings', () => {
  it('requires the shared token when no token directory is set', () => {
    expect(() => loadConfig(BASE_ENV)).toThrow(/COLLECTOR_DRAIN_TOKEN/);
  });

  it('lets the shared token be absent when a token directory is set', () => {
    const config = loadConfig({ ...BASE_ENV, COLLECTOR_DRAIN_TOKEN_DIR: '/run/drain-tokens' });
    expect(config.drainToken).toBeUndefined();
    expect(config.drainTokenDir).toBe('/run/drain-tokens');
  });

  it('keeps the shared token alongside a token directory', () => {
    const config = loadConfig({
      ...BASE_ENV,
      COLLECTOR_DRAIN_TOKEN: 'shared-token-value-0123456789',
      COLLECTOR_DRAIN_TOKEN_DIR: '/run/drain-tokens',
    });
    expect(config.drainToken).toBe('shared-token-value-0123456789');
    expect(config.drainTokenDir).toBe('/run/drain-tokens');
  });

  it('an empty token directory setting is unset, so the shared token is still required', () => {
    expect(() => loadConfig({ ...BASE_ENV, COLLECTOR_DRAIN_TOKEN_DIR: '' })).toThrow(
      /COLLECTOR_DRAIN_TOKEN/
    );
  });
});
