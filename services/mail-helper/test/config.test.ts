import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const good = {
  SITE_URL: 'https://site.test',
  SPOOL_HOST: 'mail-spool',
};

describe('loadConfig', () => {
  it('reads the defaults', () => {
    const c = loadConfig(good);
    expect(c.siteUrl).toBe('https://site.test');
    expect(c.smtpPort).toBe(25);
    expect(c.healthPort).toBe(8080);
    expect(c.budgetMs).toBeLessThan(5000);
    expect(c.maxSessions).toBeGreaterThan(0);
  });

  it('names SITE_URL when it is missing or not an https origin', () => {
    expect(() => loadConfig({ ...good, SITE_URL: undefined })).toThrow(ConfigError);
    expect(() => loadConfig({ ...good, SITE_URL: 'http://site.test' })).toThrow(/SITE_URL/);
    expect(() => loadConfig({ ...good, SITE_URL: 'https://site.test/blog' })).toThrow(/SITE_URL/);
  });

  it('refuses a send budget at or above Ghost\'s own 5 s connection and greeting time-outs', () => {
    expect(() => loadConfig({ ...good, SEND_BUDGET_MS: '5000' })).toThrow(/SEND_BUDGET_MS/);
    expect(() => loadConfig({ ...good, SEND_BUDGET_MS: '4999' })).not.toThrow();
  });

  it('requires the spool host', () => {
    expect(() => loadConfig({ ...good, SPOOL_HOST: '' })).toThrow(/SPOOL_HOST/);
  });
});
