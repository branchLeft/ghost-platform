import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const good = {
  SITE_URL: 'https://site.test',
  SPOOL_HOST: 'mail-spool',
  DB_HOST: 'db.internal.test',
  DB_NAME: 'ghost_site',
  DB_USER: 'ghost_site',
  SENDER_ADDRESS: 'hello@slug.sites.example',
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

  it("refuses a send budget at or above Ghost's own 5 s connection and greeting time-outs", () => {
    expect(() => loadConfig({ ...good, SEND_BUDGET_MS: '5000' })).toThrow(/SEND_BUDGET_MS/);
    expect(() => loadConfig({ ...good, SEND_BUDGET_MS: '4999' })).not.toThrow();
  });

  it('requires the database host, name and user; port defaults to 3306', () => {
    expect(() => loadConfig({ ...good, DB_HOST: '' })).toThrow(/DB_HOST/);
    expect(() => loadConfig({ ...good, DB_NAME: undefined })).toThrow(/DB_NAME/);
    expect(() => loadConfig({ ...good, DB_USER: undefined })).toThrow(/DB_USER/);
    expect(loadConfig(good).db.port).toBe(3306);
  });

  it('requires the spool host', () => {
    expect(() => loadConfig({ ...good, SPOOL_HOST: '' })).toThrow(/SPOOL_HOST/);
  });

  it('reads SENDER_ADDRESS as the one plain address', () => {
    expect(loadConfig(good).senderAddress).toBe('hello@slug.sites.example');
  });

  it('refuses a missing SENDER_ADDRESS, naming only the setting', () => {
    expect(() => loadConfig({ ...good, SENDER_ADDRESS: undefined })).toThrow(/^SENDER_ADDRESS: /);
  });

  it('refuses SENDER_ADDRESS that is not exactly one plain address', () => {
    const bad = [
      'hello',
      'hello@',
      '@slug.sites.example',
      'a b@slug.sites.example',
      'Paper <hello@slug.sites.example>',
      '"Paper" <hello@slug.sites.example>',
      'hello@slug.sites.example, other@slug.sites.example',
      'hello@slug.sites.example\r\nBcc: other@slug.sites.example',
      'hello@slug.sites.example\nX: y',
      'hél@slug.sites.example',
    ];
    for (const value of bad) {
      expect(() => loadConfig({ ...good, SENDER_ADDRESS: value }), value).toThrow(/SENDER_ADDRESS/);
    }
  });
});
