import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, sweegoUsable } from '../../src/config.js';
import { InvalidDemoCeilingError } from '../../src/invalidDemoCeilingError.js';

const KEY = randomBytes(32).toString('hex');

const BASE_ENV = {
  COLLECTOR_DESCRIPTOR_DIR: '/tmp/descriptors',
  COLLECTOR_DRAIN_TOKEN: 'token',
  COLLECTOR_SMTP_HOST: 'mx1.example.internal',
  COLLECTOR_SMTP_USER: 'collector',
  COLLECTOR_SMTP_PASS: 'secret',
  COLLECTOR_HEARTBEAT_URL: 'https://heartbeat.example/ping',
};

describe('loadConfig', () => {
  it('applies documented defaults', () => {
    const config = loadConfig(BASE_ENV);
    expect(config.port).toBe(8080);
    expect(config.descriptorRefreshMs).toBe(5000);
    expect(config.descriptorMaxStalenessMs).toBe(60000);
    expect(config.shimPort).toBe(8080);
    expect(config.drainTimeoutMs).toBe(40000);
    expect(config.messagesPerHour).toBe(50);
    expect(config.loginMessagesPerHour).toBe(3600);
    expect(config.bulkRampPath).toBeUndefined();
    expect(config.dedupeTtlMs).toBe(3600000);
    expect(config.dedupeStatePath).toBeUndefined();
    expect(config.bulkDeferralStatePath).toBeUndefined();
    expect(config.smtp).toEqual({
      host: 'mx1.example.internal',
      port: 587,
      secure: false,
      user: 'collector',
      pass: 'secret',
    });
    expect(config.shimScheme).toBe('http');
    expect(config.heartbeatFailureThreshold).toBe(5);
    expect(config.outcomes).toBeUndefined();
  });

  describe('bulkDeferralStatePath', () => {
    it('sits beside the dedupe state file when only that is set', () => {
      expect(
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_DEDUPE_STATE_PATH: '/var/lib/collector/submitted.json',
        }).bulkDeferralStatePath
      ).toBe('/var/lib/collector/bulk-deferral.json');
    });

    it('is the explicit path when one is set', () => {
      expect(
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_DEDUPE_STATE_PATH: '/var/lib/collector/submitted.json',
          COLLECTOR_BULK_DEFERRAL_STATE_PATH: '/var/lib/other/deferral.json',
        }).bulkDeferralStatePath
      ).toBe('/var/lib/other/deferral.json');
    });

    it('is unset when neither is set: the hold is then memory-only', () => {
      expect(loadConfig(BASE_ENV).bulkDeferralStatePath).toBeUndefined();
    });
  });

  describe('outcomes', () => {
    it('turns on only when the return path, the notification directory and the Message-ID key are all set', () => {
      expect(
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_OUTCOMES_RETURN_PATHS: 'tenant-a.example=outcomes@tenant-a.example',
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: KEY,
        }).outcomes
      ).toEqual({
        returnPaths: new Map([['tenant-a.example', 'outcomes@tenant-a.example']]),
        dsnDir: '/var/dsn',
        messageIdKey: KEY,
        pollMs: 30000,
      });
    });

    it.each([
      ['COLLECTOR_OUTCOMES_RETURN_PATHS', 'tenant-a.example=outcomes@tenant-a.example'],
      ['COLLECTOR_OUTCOMES_DSN_DIR', '/var/dsn'],
      ['COLLECTOR_OUTCOMES_MESSAGE_ID_KEY', KEY],
    ])('refuses %s without its partners', (name, value) => {
      expect(() => loadConfig({ ...BASE_ENV, [name]: value })).toThrow(/set together/);
    });

    it('refuses an outcome path with no Message-ID key, so a forged bounce can never be read', () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_OUTCOMES_RETURN_PATHS: 'tenant-a.example=outcomes@tenant-a.example',
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
        })
      ).toThrow(/COLLECTOR_OUTCOMES_MESSAGE_ID_KEY/);
    });

    it('refuses the old single return path, which was replaced by the list', () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_OUTCOMES_RETURN_PATH: 'outcomes@tenant-a.example',
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: KEY,
        })
      ).toThrow(/COLLECTOR_OUTCOMES_RETURN_PATH was replaced by COLLECTOR_OUTCOMES_RETURN_PATHS/);
    });

    it.each([
      ['a malformed pair', 'trials.example', /malformed/],
      [
        'a domain that is not a hostname',
        'bad_domain!.example=o@bad.example',
        /bad_domain!\.example/,
      ],
      [
        'a domain listed twice',
        'trials.example=o@trials.example,trials.example=p@trials.example',
        /trials\.example/,
      ],
      ['an address in another domain', 'trials.example=o@other.example', /trials\.example/],
    ])('refuses %s at start-up, naming the setting', (_label, value, pattern) => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_OUTCOMES_RETURN_PATHS: value,
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: KEY,
        })
      ).toThrow(new RegExp(`COLLECTOR_OUTCOMES_RETURN_PATHS.*${pattern.source}|${pattern.source}`));
    });

    it('refuses a key that is too short, without putting it in the error', () => {
      const short = 'not-a-real-key-but-short';
      let message = '';
      try {
        loadConfig({
          ...BASE_ENV,
          COLLECTOR_OUTCOMES_RETURN_PATHS: 'tenant-a.example=outcomes@tenant-a.example',
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: short,
        });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/at least 32 characters/);
      expect(message).not.toContain(short);
    });

    it('refuses the replaced bulk return path whether or not the outcome path is on', () => {
      for (const extra of [
        {},
        {
          COLLECTOR_OUTCOMES_RETURN_PATHS: 'tenant-a.example=login-bounces@tenant-a.example',
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: KEY,
        },
      ]) {
        expect(() =>
          loadConfig({
            ...BASE_ENV,
            ...extra,
            COLLECTOR_OUTCOMES_BULK_RETURN_PATH: 'bulk-bounces@collector.example',
          })
        ).toThrow(/COLLECTOR_OUTCOMES_BULK_RETURN_PATH.*replaced.*COLLECTOR_MX1_NL_RETURN_PATH/);
      }
    });
  });

  describe('the mx1 lane return paths', () => {
    const LANES = {
      COLLECTOR_MX1_TX_RETURN_PATH: 'bounce-tx@tx.example',
      COLLECTOR_MX1_NL_RETURN_PATH: 'bounce-nl@nl.example',
    };

    it('are unset by default', () => {
      expect(loadConfig(BASE_ENV).mx1Lanes).toBeUndefined();
    });

    it('are read when both are set, with the outcome path off', () => {
      const config = loadConfig({ ...BASE_ENV, ...LANES });
      expect(config.mx1Lanes).toEqual({ tx: 'bounce-tx@tx.example', nl: 'bounce-nl@nl.example' });
      expect(config.outcomes).toBeUndefined();
    });

    it.each(Object.keys(LANES))('refuses %s without its partner', (name) => {
      expect(() => loadConfig({ ...BASE_ENV, [name]: LANES[name as keyof typeof LANES] })).toThrow(
        /set together/
      );
    });

    it('refuses a value that is not a plain address', () => {
      expect(() =>
        loadConfig({ ...BASE_ENV, ...LANES, COLLECTOR_MX1_NL_RETURN_PATH: 'Bounce <b@nl.example>' })
      ).toThrow(/plain address/);
    });

    it('refuses both on one domain', () => {
      expect(() =>
        loadConfig({ ...BASE_ENV, ...LANES, COLLECTOR_MX1_NL_RETURN_PATH: 'bounce-nl@tx.example' })
      ).toThrow(/different domains/);
    });

    it('turn the outcome path on with the notification directory and the Message-ID key, and no return path', () => {
      expect(
        loadConfig({
          ...BASE_ENV,
          ...LANES,
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: KEY,
        }).outcomes
      ).toEqual({ dsnDir: '/var/dsn', messageIdKey: KEY, pollMs: 30000 });
    });

    it.each([
      ['COLLECTOR_OUTCOMES_DSN_DIR', '/var/dsn'],
      ['COLLECTOR_OUTCOMES_MESSAGE_ID_KEY', KEY],
    ])('refuse %s without its partner, so the outcome path is never on unsigned', (name, value) => {
      expect(() => loadConfig({ ...BASE_ENV, ...LANES, [name]: value })).toThrow(/set together/);
    });

    it('refuse a Message-ID key that is too short', () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          ...LANES,
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: 'too-short',
        })
      ).toThrow(/at least 32 characters/);
    });

    it('refuse the single outcome return path beside them: two settings would name the envelope sender', () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          ...LANES,
          COLLECTOR_OUTCOMES_RETURN_PATHS: 'tenant-a.example=outcomes@tenant-a.example',
          COLLECTOR_OUTCOMES_DSN_DIR: '/var/dsn',
          COLLECTOR_OUTCOMES_MESSAGE_ID_KEY: KEY,
        })
      ).toThrow(/COLLECTOR_OUTCOMES_RETURN_PATHS.*COLLECTOR_MX1_TX_RETURN_PATH/);
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          ...LANES,
          COLLECTOR_OUTCOMES_RETURN_PATHS: 'tenant-a.example=outcomes@tenant-a.example',
        })
      ).toThrow(/COLLECTOR_OUTCOMES_RETURN_PATHS.*COLLECTOR_MX1_TX_RETURN_PATH/);
    });
  });

  it.each([
    'COLLECTOR_DESCRIPTOR_DIR',
    'COLLECTOR_DRAIN_TOKEN',
    'COLLECTOR_SMTP_HOST',
    'COLLECTOR_SMTP_USER',
    'COLLECTOR_SMTP_PASS',
    'COLLECTOR_HEARTBEAT_URL',
  ])('throws when %s is missing', (name) => {
    const env = { ...BASE_ENV, [name]: undefined };
    expect(() => loadConfig(env)).toThrow(new RegExp(name));
  });

  it('honours overrides', () => {
    const config = loadConfig({
      ...BASE_ENV,
      PORT: '9090',
      COLLECTOR_MESSAGES_PER_HOUR: '200',
      COLLECTOR_SHIM_PORT: '9999',
      COLLECTOR_SMTP_SECURE: 'true',
      COLLECTOR_SMTP_PORT: '465',
    });
    expect(config.port).toBe(9090);
    expect(config.messagesPerHour).toBe(200);
    expect(config.shimPort).toBe(9999);
    expect(config.smtp.secure).toBe(true);
    expect(config.smtp.port).toBe(465);
  });

  it('ignores a non-positive override and falls back to the default', () => {
    const config = loadConfig({ ...BASE_ENV, COLLECTOR_MESSAGES_PER_HOUR: '-5' });
    expect(config.messagesPerHour).toBe(50);
  });

  it('accepts an explicit https shim scheme -- the real mx1 topology, per the PR body runbook', () => {
    const config = loadConfig({ ...BASE_ENV, COLLECTOR_SHIM_SCHEME: 'https' });
    expect(config.shimScheme).toBe('https');
  });

  it('rejects a shim scheme that is neither http nor https', () => {
    expect(() => loadConfig({ ...BASE_ENV, COLLECTOR_SHIM_SCHEME: 'ftp' })).toThrow(
      /COLLECTOR_SHIM_SCHEME must be "http" or "https"/
    );
  });

  it('honours an overridden heartbeat failure threshold', () => {
    const config = loadConfig({ ...BASE_ENV, COLLECTOR_HEARTBEAT_FAILURE_THRESHOLD: '10' });
    expect(config.heartbeatFailureThreshold).toBe(10);
  });

  describe('the Sweego relay', () => {
    const SWEEGO_ENV = {
      ...BASE_ENV,
      COLLECTOR_SWEEGO_SMTP_HOST: 'SWEEGO_RELAY_HOST',
      COLLECTOR_SWEEGO_SMTP_USER: 'SWEEGO_RELAY_USER',
      COLLECTOR_SWEEGO_SMTP_PASS_FILE: '/etc/collector/sweego-credential',
      COLLECTOR_SWEEGO_MESSAGES_PER_HOUR: '120',
    };

    it('is absent, with its pin settings at their defaults, unless the host is set', () => {
      const config = loadConfig(BASE_ENV);
      expect(config.sweego).toBeUndefined();
      expect(config.pinStateDir).toBeUndefined();
      expect(config.stateWitnessDir).toBeUndefined();
      expect(config.pinTtlMs).toBe(35 * 24 * 60 * 60 * 1000);
    });

    it('carries the state witness directory when it is set', () => {
      expect(
        loadConfig({ ...BASE_ENV, COLLECTOR_STATE_WITNESS_DIR: '/var/witness' }).stateWitnessDir
      ).toBe('/var/witness');
    });

    it('carries the credential file path and its own rate, with documented defaults', () => {
      expect(loadConfig(SWEEGO_ENV).sweego).toEqual({
        host: 'SWEEGO_RELAY_HOST',
        port: 587,
        secure: false,
        user: 'SWEEGO_RELAY_USER',
        passFile: '/etc/collector/sweego-credential',
        messagesPerHour: 120,
        throttleConfigPath: undefined,
        timeoutMs: 20000,
        accountCap: undefined,
        usageStatePath: undefined,
      });
    });

    it('carries the account-wide cap and the counter file, with no default for either', () => {
      const sweego = loadConfig({
        ...SWEEGO_ENV,
        COLLECTOR_SWEEGO_ACCOUNT_CAP: '5000',
        COLLECTOR_SWEEGO_USAGE_STATE_PATH: '/var/lib/collector/sweego-usage.json',
      }).sweego;
      expect(sweego?.accountCap).toBe(5000);
      expect(sweego?.usageStatePath).toBe('/var/lib/collector/sweego-usage.json');
      const bare = loadConfig(SWEEGO_ENV).sweego;
      expect(bare?.accountCap).toBeUndefined();
      expect(bare?.usageStatePath).toBeUndefined();
    });

    it.each([['0'], ['-3'], ['1.5'], ['plenty'], ['Infinity']])(
      'refuses %s as the account cap: there is no unlimited',
      (value) => {
        expect(() => loadConfig({ ...SWEEGO_ENV, COLLECTOR_SWEEGO_ACCOUNT_CAP: value })).toThrow(
          /COLLECTOR_SWEEGO_ACCOUNT_CAP/
        );
      }
    );

    it('refuses the cap and the counter file without the host, rather than ignoring them', () => {
      expect(() => loadConfig({ ...BASE_ENV, COLLECTOR_SWEEGO_ACCOUNT_CAP: '5000' })).toThrow(
        /COLLECTOR_SWEEGO_SMTP_HOST/
      );
      expect(() =>
        loadConfig({ ...BASE_ENV, COLLECTOR_SWEEGO_USAGE_STATE_PATH: '/var/lib/x.json' })
      ).toThrow(/COLLECTOR_SWEEGO_SMTP_HOST/);
    });

    describe('the newsletter threshold and the suspension files', () => {
      const WITH_CAP = {
        ...SWEEGO_ENV,
        COLLECTOR_SWEEGO_ACCOUNT_CAP: '5000',
        COLLECTOR_SWEEGO_USAGE_STATE_PATH: '/var/lib/collector/sweego-usage.json',
      };

      it('has no newsletter threshold unless it is set', () => {
        expect(loadConfig(WITH_CAP).sweego?.newsletterCap).toBeUndefined();
      });

      it('carries a threshold strictly below the account cap', () => {
        expect(
          loadConfig({ ...WITH_CAP, COLLECTOR_SWEEGO_NEWSLETTER_CAP: '4750' }).sweego?.newsletterCap
        ).toBe(4750);
        expect(
          loadConfig({ ...WITH_CAP, COLLECTOR_SWEEGO_NEWSLETTER_CAP: '4999' }).sweego?.newsletterCap
        ).toBe(4999);
      });

      it.each([['5000'], ['5001'], ['0'], ['-3'], ['1.5'], ['plenty'], ['Infinity']])(
        'refuses %s as the newsletter threshold',
        (value) => {
          expect(() => loadConfig({ ...WITH_CAP, COLLECTOR_SWEEGO_NEWSLETTER_CAP: value })).toThrow(
            /COLLECTOR_SWEEGO_NEWSLETTER_CAP/
          );
        }
      );

      it('refuses a threshold with no account cap to sit below', () => {
        expect(() => loadConfig({ ...SWEEGO_ENV, COLLECTOR_SWEEGO_NEWSLETTER_CAP: '10' })).toThrow(
          /COLLECTOR_SWEEGO_ACCOUNT_CAP/
        );
      });

      it('refuses a threshold without the host, rather than ignoring it', () => {
        expect(() => loadConfig({ ...BASE_ENV, COLLECTOR_SWEEGO_NEWSLETTER_CAP: '10' })).toThrow(
          /COLLECTOR_SWEEGO_SMTP_HOST/
        );
      });

      it('keeps the suspension files beside the counter file unless told otherwise', () => {
        const sweego = loadConfig(WITH_CAP).sweego;
        expect(sweego?.suspensionStatePath).toBe('/var/lib/collector/sweego-suspension.json');
        expect(sweego?.suspendFilePath).toBe('/var/lib/collector/sweego-suspend');
      });

      it('takes the suspension files from their own settings', () => {
        const sweego = loadConfig({
          ...WITH_CAP,
          COLLECTOR_SWEEGO_SUSPENSION_STATE_PATH: '/var/lib/other/latch.json',
          COLLECTOR_SWEEGO_SUSPEND_FILE_PATH: '/etc/collector/suspend',
        }).sweego;
        expect(sweego?.suspensionStatePath).toBe('/var/lib/other/latch.json');
        expect(sweego?.suspendFilePath).toBe('/etc/collector/suspend');
      });

      it('has no suspension file without the counter file or a path of its own', () => {
        expect(loadConfig(SWEEGO_ENV).sweego?.suspensionStatePath).toBeUndefined();
        expect(loadConfig(SWEEGO_ENV).sweego?.suspendFilePath).toBeUndefined();
      });
    });

    it('is usable only with the relay, the cap and the counter file all set', () => {
      const full = {
        ...SWEEGO_ENV,
        COLLECTOR_SWEEGO_ACCOUNT_CAP: '5000',
        COLLECTOR_SWEEGO_USAGE_STATE_PATH: '/var/lib/collector/sweego-usage.json',
      };
      expect(sweegoUsable(loadConfig(full).sweego)).toBe(true);
      expect(sweegoUsable(loadConfig(SWEEGO_ENV).sweego)).toBe(false);
      expect(
        sweegoUsable(loadConfig({ ...full, COLLECTOR_SWEEGO_ACCOUNT_CAP: undefined }).sweego)
      ).toBe(false);
      expect(
        sweegoUsable(loadConfig({ ...full, COLLECTOR_SWEEGO_USAGE_STATE_PATH: undefined }).sweego)
      ).toBe(false);
      expect(sweegoUsable(loadConfig(BASE_ENV).sweego)).toBe(false);
    });

    it.each([
      'COLLECTOR_SWEEGO_SMTP_USER',
      'COLLECTOR_SWEEGO_SMTP_PASS_FILE',
      'COLLECTOR_SWEEGO_MESSAGES_PER_HOUR',
    ])('throws when the host is set but %s is missing', (name) => {
      expect(() => loadConfig({ ...SWEEGO_ENV, [name]: undefined })).toThrow(new RegExp(name));
    });

    it.each([['0'], ['-3'], ['plenty']])(
      'refuses %s as the Sweego rate: the plan sets it, so there is no fallback',
      (value) => {
        expect(() =>
          loadConfig({ ...SWEEGO_ENV, COLLECTOR_SWEEGO_MESSAGES_PER_HOUR: value })
        ).toThrow(/COLLECTOR_SWEEGO_MESSAGES_PER_HOUR/);
      }
    );

    it('refuses a Sweego setting without the host, rather than ignoring it', () => {
      expect(() =>
        loadConfig({ ...BASE_ENV, COLLECTOR_SWEEGO_SMTP_PASS_FILE: '/etc/collector/credential' })
      ).toThrow(/COLLECTOR_SWEEGO_SMTP_HOST/);
    });

    it('refuses the credential as a value', () => {
      expect(() => loadConfig({ ...SWEEGO_ENV, COLLECTOR_SWEEGO_SMTP_PASS: 'a-value' })).toThrow(
        /read from a file/
      );
    });
  });
});

describe('loadConfig: the IP2 newsletter lane', () => {
  const LANES = {
    COLLECTOR_MX1_TX_RETURN_PATH: 'bounce-tx@tx.example',
    COLLECTOR_MX1_NL_RETURN_PATH: 'bounce-nl@nl.example',
  };

  it('is off while the state path is unset', () => {
    expect(loadConfig(BASE_ENV).ip2).toBeUndefined();
    expect(loadConfig({ ...BASE_ENV, ...LANES }).ip2).toBeUndefined();
  });

  it('reads both paths', () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        ...LANES,
        COLLECTOR_IP2_STATE_PATH: '/state/ip2.json',
        COLLECTOR_IP2_COUNTER_PATH: '/var/ip2-count.json',
      }).ip2
    ).toEqual({ statePath: '/state/ip2.json', counterPath: '/var/ip2-count.json' });
  });

  it('refuses to start with the state path and no counter path', () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ...LANES, COLLECTOR_IP2_STATE_PATH: '/state/ip2.json' })
    ).toThrow(/COLLECTOR_IP2_COUNTER_PATH/);
  });

  it('refuses to start with a counter path and no state path', () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ...LANES, COLLECTOR_IP2_COUNTER_PATH: '/var/ip2-count.json' })
    ).toThrow(/COLLECTOR_IP2_STATE_PATH/);
  });

  it('refuses to start without the lane return paths: the newsletter lane has no meaning without them', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        COLLECTOR_IP2_STATE_PATH: '/state/ip2.json',
        COLLECTOR_IP2_COUNTER_PATH: '/var/ip2-count.json',
      })
    ).toThrow(/COLLECTOR_MX1_NL_RETURN_PATH/);
  });
});

describe('the demo mail ceilings, one per class at slot and estate level', () => {
  const CEILING_VARIABLES = [
    ['COLLECTOR_DEMO_SLOT_TRANSACTIONAL_CEILING', 'slotCeiling', 'transactional'],
    ['COLLECTOR_DEMO_SLOT_BULK_CEILING', 'slotCeiling', 'bulk'],
    ['COLLECTOR_DEMO_ESTATE_TRANSACTIONAL_CEILING', 'estateCeiling', 'transactional'],
    ['COLLECTOR_DEMO_ESTATE_BULK_CEILING', 'estateCeiling', 'bulk'],
  ] as const;

  const defaults = (): Pick<
    ReturnType<typeof loadConfig>['demoCeilings'],
    'slotCeiling' | 'estateCeiling'
  > => ({
    slotCeiling: { transactional: 20, bulk: 20 },
    estateCeiling: { transactional: 100, bulk: 100 },
  });

  it('defaults to 20 per slot and 100 per estate, for each class', () => {
    expect(loadConfig(BASE_ENV).demoCeilings).toMatchObject(defaults());
  });

  it.each(CEILING_VARIABLES)(
    'reads %s into %s.%s and changes nothing else',
    (name, level, mailClass) => {
      const expected = defaults();
      expected[level][mailClass] = 7;
      expect(loadConfig({ ...BASE_ENV, [name]: '7' }).demoCeilings).toMatchObject(expected);
    }
  );

  it.each(CEILING_VARIABLES)('treats an empty %s as unset', (name) => {
    expect(loadConfig({ ...BASE_ENV, [name]: '' }).demoCeilings).toMatchObject(defaults());
  });

  describe.each(CEILING_VARIABLES)('%s', (name) => {
    it.each([
      ['0'],
      ['-3'],
      ['1.5'],
      ['plenty'],
      ['Infinity'],
      ['NaN'],
      ['1e2'],
      ['0x10'],
      [' 5'],
      ['5 '],
      ['+5'],
      ['9007199254740993'],
    ])('refuses %j and names the variable', (value) => {
      const attempt = (): unknown => loadConfig({ ...BASE_ENV, [name]: value });
      expect(attempt).toThrow(InvalidDemoCeilingError);
      expect(attempt).toThrow(new RegExp(name));
    });
  });
});
