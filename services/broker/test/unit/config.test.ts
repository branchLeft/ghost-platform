import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig, verdictHopGidFromEnv, type BrokerEnv } from '../../src/config.js';

const GOLDEN_PORTS_PATH = fileURLToPath(
  new URL('../../../../demo-host/provision/slot-ports.golden.json', import.meta.url)
);

function validEnv(overrides: Partial<BrokerEnv> = {}): BrokerEnv {
  return {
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
    BROKER_VERDICT_HOP_GID: '31200',
    ...overrides,
  };
}

const readKey32 = () => Buffer.alloc(32, 7);

describe('loadConfig', () => {
  it('loads every required field, with defaults applied for everything optional', () => {
    const config = loadConfig(validEnv(), readKey32);
    expect(config.port).toBe(8090);
    expect(config.host).toBe('127.0.0.1');
    expect(config.slotsPath).toBe('/data/slots.json');
    expect(config.leaseDir).toBe('/data/lease');
    expect(config.stateDir).toBe('/data/state');
    expect(config.drainFlagDir).toBe('/data/drain-flags');
    expect(config.slotDirBase).toBe('/opt/branchleft');
    expect(config.imageTmpDir).toBe('/data/image-tmp');
    expect(config.imageMaxBytes).toBe(4 * 1024 * 1024 * 1024);
    expect(config.verifyKey).toEqual(Buffer.alloc(32, 7));
    expect(config.replayWindowSeconds).toBe(60);
    expect(config.wrapperCommand).toBe('/usr/local/sbin/branchleft-slot');
    expect(config.wrapperPrefix).toEqual(['sudo', '-n']);
    expect(config.wrapperTimeoutMs).toBe(30_000);
    // A detach hashes a whole tenancy: its own, longer bound.
    expect(config.wrapperDetachTimeoutMs).toBe(600_000);
    expect(config.zones).toEqual({
      demoZone: 'demo-domain.example.test',
      platformZone: 'platform-domain.example.test',
      ownedDomains: ['demo-domain.example.test', 'platform-domain.example.test'],
      demoMailDomain: 'demo-mail.example.test',
    });
    expect(config.slotLiterals).toEqual(['0', '1', '2', '3', '4', '5', '6']);
    expect(config.drainPollTimeoutMs).toBe(30_000);
    expect(config.healthCheckTimeoutMs).toBe(2_000);
    expect(config.ghostReadyPollTimeoutMs).toBe(30_000);
    expect(config.healthPortBase).toBe(10100);
    // The broker's default and the shared golden fixture must agree: a
    // default moved on one side only would desync the slot health ports
    // the edge and the router are built against.
    const golden = JSON.parse(readFileSync(GOLDEN_PORTS_PATH, 'utf8')) as {
      healthPortBase: number;
    };
    expect(config.healthPortBase).toBe(golden.healthPortBase);
    expect(typeof config.nowMs()).toBe('number');
  });

  it('refuses a verify key that is not exactly 32 bytes', () => {
    expect(() => loadConfig(validEnv(), () => Buffer.alloc(31))).toThrow(/exactly 32 raw bytes/);
    expect(() => loadConfig(validEnv(), () => Buffer.alloc(33))).toThrow(/exactly 32 raw bytes/);
  });

  it.each([
    'BROKER_VERIFY_KEY_FILE',
    'BROKER_SLOTS_FILE',
    'BROKER_LEASE_DIR',
    'BROKER_STATE_DIR',
    'BROKER_DRAIN_FLAG_DIR',
    'BROKER_SLOT_DIR_BASE',
    'BROKER_IMAGE_TMP_DIR',
    'BROKER_DEMO_ZONE',
    'BROKER_PLATFORM_ZONE',
    'BROKER_OWNED_DOMAINS',
    'BROKER_DEMO_MAIL_DOMAIN',
    'BROKER_VERDICT_HOP_GID',
  ])('refuses to start with %s unset', (name) => {
    const env = validEnv({ [name]: undefined });
    expect(() => loadConfig(env, readKey32)).toThrow(
      new RegExp(`Missing required environment variable ${name}`)
    );
  });

  it('refuses to start without BROKER_VERDICT_HOP_GID, and never defaults it', () => {
    const env = validEnv({ BROKER_VERDICT_HOP_GID: undefined });
    expect(() => loadConfig(env, readKey32)).toThrow(/BROKER_VERDICT_HOP_GID/);
  });

  it('carries the hop group it read onto the config', () => {
    expect(loadConfig(validEnv(), readKey32).verdictHopGid).toBe(31200);
  });

  it('respects explicit overrides for every optional field', () => {
    const config = loadConfig(
      validEnv({
        PORT: '9999',
        LISTEN_HOST: '0.0.0.0',
        BROKER_REPLAY_WINDOW_SECONDS: '120',
        BROKER_WRAPPER_COMMAND: '/tmp/stand-in',
        BROKER_WRAPPER_PREFIX: '',
        BROKER_WRAPPER_TIMEOUT_MS: '5000',
        BROKER_WRAPPER_DETACH_TIMEOUT_MS: '90000',
        BROKER_SLOT_LITERALS: '0,1',
        BROKER_DRAIN_POLL_TIMEOUT_MS: '10000',
        BROKER_HEALTH_TIMEOUT_MS: '3000',
        BROKER_GHOST_READY_TIMEOUT_MS: '15000',
        BROKER_HEALTH_PORT_BASE: '9200',
        BROKER_IMAGE_MAX_BYTES: '1024',
      }),
      readKey32
    );
    expect(config.port).toBe(9999);
    expect(config.host).toBe('0.0.0.0');
    expect(config.replayWindowSeconds).toBe(120);
    expect(config.wrapperCommand).toBe('/tmp/stand-in');
    // An explicit empty prefix (the sandbox running the stand-in directly,
    // no `sudo`) is a real, distinct configuration from "unset" -- filter(Boolean)
    // on an empty string yields [], not ['sudo', '-n'].
    expect(config.wrapperPrefix).toEqual([]);
    expect(config.wrapperTimeoutMs).toBe(5000);
    expect(config.wrapperDetachTimeoutMs).toBe(90_000);
    expect(config.slotLiterals).toEqual(['0', '1']);
    expect(config.drainPollTimeoutMs).toBe(10_000);
    expect(config.healthCheckTimeoutMs).toBe(3_000);
    expect(config.ghostReadyPollTimeoutMs).toBe(15_000);
    expect(config.healthPortBase).toBe(9200);
    expect(config.imageMaxBytes).toBe(1024);
  });

  it('rejects a non-numeric or out-of-range value for a bounded integer field', () => {
    expect(() => loadConfig(validEnv({ PORT: 'not-a-number' }), readKey32)).toThrow(
      /must be a whole number/
    );
    expect(() => loadConfig(validEnv({ PORT: '999999' }), readKey32)).toThrow(
      /must be a whole number/
    );
    expect(() => loadConfig(validEnv({ PORT: '0' }), readKey32)).toThrow(/must be a whole number/);
  });

  it('splits and trims a comma-separated owned-domains list, dropping empty entries', () => {
    const config = loadConfig(
      validEnv({ BROKER_OWNED_DOMAINS: ' a.example.test , ,b.example.test ' }),
      readKey32
    );
    expect(config.zones.ownedDomains).toEqual(['a.example.test', 'b.example.test']);
  });

  it('reads the verify key through the injected readKey function, at the required path', () => {
    const calls: string[] = [];
    loadConfig(validEnv({ BROKER_VERIFY_KEY_FILE: '/custom/path' }), (path) => {
      calls.push(path);
      return Buffer.alloc(32);
    });
    expect(calls).toEqual(['/custom/path']);
  });
});

describe('verdictHopGidFromEnv', () => {
  it('reads a whole number of 1 or more', () => {
    expect(verdictHopGidFromEnv({ BROKER_VERDICT_HOP_GID: '31200' })).toBe(31200);
  });

  it('refuses a missing or empty value, naming it, and never defaults', () => {
    expect(() => verdictHopGidFromEnv({})).toThrow(/BROKER_VERDICT_HOP_GID/);
    expect(() => verdictHopGidFromEnv({ BROKER_VERDICT_HOP_GID: '' })).toThrow(
      /BROKER_VERDICT_HOP_GID/
    );
  });

  it.each(['0', '-1', '1.5', 'abc', ' 31200', '031200', '2147483648'])(
    'refuses the malformed value %j',
    (raw) => {
      expect(() => verdictHopGidFromEnv({ BROKER_VERDICT_HOP_GID: raw })).toThrow(
        /BROKER_VERDICT_HOP_GID/
      );
    }
  );
});
