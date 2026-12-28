import { describe, expect, it } from 'vitest';
import { type BrokerEnv, loadConfig } from '../../src/config.js';

const BASE: BrokerEnv = {
  BROKER_VERIFY_KEY_FILE: '/keys/verify.raw',
  BROKER_SLOTS_FILE: '/data/slots.json',
  BROKER_LEASE_DIR: '/data/lease',
  BROKER_STATE_DIR: '/data/state',
  BROKER_DRAIN_FLAG_DIR: '/data/drain-flags',
  BROKER_SLOT_DIR_BASE: '/opt/branchleft',
  BROKER_IMAGE_TMP_DIR: '/data/image-tmp',
  BROKER_DEMO_ZONE: 'demo-domain.example.test',
  BROKER_PLATFORM_ZONE: 'platform-domain.example.test',
  BROKER_OWNED_DOMAINS: 'demo-domain.example.test,platform-domain.example.test',
  BROKER_DEMO_MAIL_DOMAIN: 'demo-mail.example.test',
};

describe('loadConfig: the promotion-only key', () => {
  it('is absent when BROKER_PROMOTION_VERIFY_KEY_FILE is not set, and no other file is read', () => {
    const reads: string[] = [];
    const config = loadConfig(BASE, (path) => {
      reads.push(path);
      return Buffer.alloc(32);
    });
    expect(config.promotionVerifyKey).toBeUndefined();
    expect(reads).toEqual(['/keys/verify.raw']);
  });

  it('reads the promotion key from its own path when it is set', () => {
    const reads: string[] = [];
    const config = loadConfig(
      { ...BASE, BROKER_PROMOTION_VERIFY_KEY_FILE: '/keys/promotion.raw' },
      (path) => {
        reads.push(path);
        return Buffer.alloc(32, 7);
      }
    );
    expect(reads).toEqual(['/keys/verify.raw', '/keys/promotion.raw']);
    expect(config.promotionVerifyKey?.equals(Buffer.alloc(32, 7))).toBe(true);
  });

  it('refuses a promotion key that is not exactly 32 raw bytes', () => {
    const env = { ...BASE, BROKER_PROMOTION_VERIFY_KEY_FILE: '/keys/promotion.raw' };
    expect(() =>
      loadConfig(env, (path) => (path === '/keys/verify.raw' ? Buffer.alloc(32) : Buffer.alloc(16)))
    ).toThrow('BROKER_PROMOTION_VERIFY_KEY_FILE must hold exactly 32 raw bytes');
  });
});
