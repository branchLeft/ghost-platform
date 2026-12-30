import { describe, expect, it } from 'vitest';
import {
  LIFECYCLE_VARIABLES as V,
  LifecycleConfigError,
  loadLifecycleConfig,
  loadStopConfig,
} from '../src/lifecycle/config.js';

const DATABASE_FILE = '/run/lifecycle/database-url';
const PASSWORD_FILE = '/run/lifecycle/smtp-password';
const DATABASE_URL = 'postgres://provisioner-login:DB_SECRET_MARKER@db:5432/portal';
const SMTP_SECRET = 'SMTP_SECRET_MARKER';
const SENDER = 'sender@example.org';

const VALID: Record<string, string> = {
  [V.databaseUrlFile]: DATABASE_FILE,
  [V.brokerUrl]: 'http://127.0.0.1:18080',
  [V.brokerKeyFile]: '/run/lifecycle/broker-signing-key',
  [V.estateFile]: '/run/lifecycle/estate.json',
  [V.sinkDir]: '/var/lib/mail-sink',
  [V.stateDir]: '/var/lib/demo-lifecycle',
  [V.slots]: '0,1,2,3,4,5',
  [V.ownerEmail]: 'owner@example.org',
  [V.smtpHost]: 'mx.example.org',
  [V.smtpPort]: '587',
  [V.smtpUser]: SENDER,
  [V.smtpPasswordFile]: PASSWORD_FILE,
  [V.smtpSender]: SENDER,
};

/** Serves the two credential files and counts each read. */
function files(overrides: Record<string, string> = {}): {
  read: (path: string) => string;
  reads: string[];
} {
  const contents: Record<string, string> = {
    [DATABASE_FILE]: `${DATABASE_URL}\n`,
    [PASSWORD_FILE]: `${SMTP_SECRET}\n`,
    ...overrides,
  };
  const reads: string[] = [];
  return {
    reads,
    read(path) {
      reads.push(path);
      const content = contents[path];
      if (content === undefined) throw new Error(`ENOENT ${path}`);
      return content;
    },
  };
}

function without(...names: string[]): Record<string, string> {
  const copy = { ...VALID };
  for (const name of names) delete copy[name];
  return copy;
}

function failure(env: Record<string, string | undefined>, source = files()): LifecycleConfigError {
  try {
    loadLifecycleConfig(env, source.read);
  } catch (error) {
    expect(error).toBeInstanceOf(LifecycleConfigError);
    return error as LifecycleConfigError;
  }
  throw new Error('expected the configuration to be refused');
}

describe('a valid environment', () => {
  it('gives the settings, the credentials read from their files and trimmed', () => {
    const config = loadLifecycleConfig(VALID, files().read);
    expect(config).toEqual({
      databaseUrl: DATABASE_URL,
      brokerUrl: 'http://127.0.0.1:18080',
      brokerKeyFile: '/run/lifecycle/broker-signing-key',
      estateFile: '/run/lifecycle/estate.json',
      sinkDir: '/var/lib/mail-sink',
      stateDir: '/var/lib/demo-lifecycle',
      slots: [0, 1, 2, 3, 4, 5],
      ownerEmail: 'owner@example.org',
      smtp: {
        host: 'mx.example.org',
        port: 587,
        security: 'STARTTLS',
        user: SENDER,
        password: SMTP_SECRET,
        sender: SENDER,
      },
    });
  });

  it('names the break-glass public key file only when the setting is given, and gives its path', () => {
    expect(loadLifecycleConfig(VALID, files().read).breakGlassPublicKeyFile).toBeUndefined();
    const named = loadLifecycleConfig(
      { ...VALID, [V.breakGlassPublicKeyFile]: '/run/lifecycle/break-glass.pub' },
      files().read
    );
    expect(named.breakGlassPublicKeyFile).toBe('/run/lifecycle/break-glass.pub');
  });

  it('reads each credential file once and no other file', () => {
    const source = files();
    loadLifecycleConfig(VALID, source.read);
    expect(source.reads.sort()).toEqual([DATABASE_FILE, PASSWORD_FILE].sort());
  });

  it.each([
    ['0', [0]],
    ['5,0', [5, 0]],
    [' 1 , 3 ', [1, 3]],
  ])('takes the slot list %j as %j', (value, expected) => {
    expect(loadLifecycleConfig({ ...VALID, [V.slots]: value }, files().read).slots).toEqual(
      expected
    );
  });

  it('accepts an https broker address and a sender in another letter case', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.brokerUrl]: 'https://broker.example.org',
        [V.smtpSender]: SENDER.toUpperCase(),
      },
      files().read
    );
    expect(config.brokerUrl).toBe('https://broker.example.org');
  });

  it.each(['hello@example.org', 'hello@EXAMPLE.org'])(
    'takes the sender %s for another login of the same mail domain, and keeps both',
    (sender) => {
      const { smtp } = loadLifecycleConfig({ ...VALID, [V.smtpSender]: sender }, files().read);
      expect({ user: smtp.user, sender: smtp.sender }).toEqual({ user: SENDER, sender });
    }
  );
});

/** Settings whose absence means nobody and no page: not asked of an environment. */
const OPTIONAL: readonly string[] = [
  V.arrivalAccounts,
  V.arrivalAccountListFile,
  V.trialPageUrl,
  V.demoBindingsFile,
  V.breakGlassPublicKeyFile,
];
const REQUIRED = Object.values(V).filter((name) => !OPTIONAL.includes(name));

describe('anything missing or malformed is refused, naming the variable and no value', () => {
  it.each(REQUIRED)('refuses an environment without %s', (name) => {
    expect(failure(without(name)).variables).toEqual([name]);
  });

  it.each([
    [V.databaseUrlFile, 'relative/path'],
    [V.databaseUrlFile, ''],
    [V.brokerUrl, 'not a url'],
    [V.brokerUrl, 'ftp://broker.example.org'],
    [V.brokerUrl, 'http://user:pass@127.0.0.1:18080'],
    [V.brokerUrl, ''],
    [V.brokerKeyFile, 'key'],
    [V.estateFile, 'estate.json'],
    [V.breakGlassPublicKeyFile, 'break-glass.pub'],
    [V.sinkDir, 'sink'],
    [V.stateDir, '  '],
    [V.slots, ''],
    [V.slots, '6'],
    [V.slots, '-1'],
    [V.slots, '1,1'],
    [V.slots, '1,,2'],
    [V.slots, 'a'],
    [V.slots, '1.5'],
    [V.slots, '00'],
    [V.ownerEmail, 'not-an-address'],
    [V.ownerEmail, 'owner@example.org\r\nBcc: other@example.org'],
    [V.ownerEmail, 'a@b@c'],
    [V.smtpHost, ' '],
    [V.smtpPort, '0'],
    [V.smtpPort, '65536'],
    [V.smtpPort, '58x7'],
    [V.smtpPort, '1e3'],
    [V.smtpPort, '-587'],
    [V.smtpUser, 'not-an-address'],
    [V.smtpPasswordFile, 'relative'],
    [V.smtpSender, 'not-an-address'],
  ])('refuses %s = %j', (name, value) => {
    expect(failure({ ...VALID, [name]: value }).variables).toEqual([name]);
  });

  it('refuses a credential file that is missing, empty or unreadable', () => {
    expect(failure(VALID, files({ [PASSWORD_FILE]: '' })).variables).toEqual([V.smtpPasswordFile]);
    expect(failure(VALID, files({ [PASSWORD_FILE]: '  \n' })).variables).toEqual([
      V.smtpPasswordFile,
    ]);
    const missing = files();
    const failing = (path: string): string => {
      if (path === DATABASE_FILE) throw new Error('EACCES');
      return missing.read(path);
    };
    try {
      loadLifecycleConfig(VALID, failing);
      expect.unreachable('the database file could not be read');
    } catch (error) {
      expect((error as LifecycleConfigError).variables).toEqual([V.databaseUrlFile]);
    }
  });

  it.each(['mysql://db/portal', 'not a url', 'postgres', ''])(
    'refuses a database file holding %j',
    (content) => {
      expect(failure(VALID, files({ [DATABASE_FILE]: content })).variables).toEqual([
        V.databaseUrlFile,
      ]);
    }
  );

  it.each(['sender@example.com', 'sender@mail.example.org', 'sender@notexample.org'])(
    'refuses the sender %s, outside the mail domain of the login, naming both',
    (sender) => {
      expect(failure({ ...VALID, [V.smtpSender]: sender }).variables).toEqual([
        V.smtpSender,
        V.smtpUser,
      ]);
    }
  );

  it('names every bad variable at once, once each', () => {
    const error = failure({ ...VALID, [V.slots]: '9', [V.stateDir]: 'x', [V.smtpPort]: '0' });
    expect(error.variables).toEqual([V.stateDir, V.slots, V.smtpPort]);
  });

  it('refuses an empty environment, naming all thirteen', () => {
    expect(failure({}).variables).toHaveLength(REQUIRED.length);
  });

  it('carries no value, path or file content in the message or anywhere on the error', () => {
    const error = failure({
      ...VALID,
      [V.brokerUrl]: 'http://user:URL_SECRET_MARKER@127.0.0.1',
      [V.smtpPort]: '0',
      [V.slots]: 'SLOT_MARKER',
    });
    const shown = `${error.message} ${JSON.stringify(error)} ${error.stack ?? ''}`;
    for (const marker of [
      'URL_SECRET_MARKER',
      'SLOT_MARKER',
      DATABASE_URL,
      'DB_SECRET_MARKER',
      SMTP_SECRET,
      DATABASE_FILE,
      PASSWORD_FILE,
      'owner@example.org',
      'mx.example.org',
    ]) {
      expect(shown).not.toContain(marker);
    }
    expect(error.message).toContain(V.brokerUrl);
  });
});

/** The three settings the stop pass reads, and nothing else. */
const STOP_VALID: Record<string, string> = {
  [V.databaseUrlFile]: DATABASE_FILE,
  [V.brokerUrl]: 'http://127.0.0.1:18080',
  [V.brokerKeyFile]: '/run/lifecycle/broker-signing-key',
};

function stopFailure(
  env: Record<string, string | undefined>,
  source = files()
): LifecycleConfigError {
  try {
    loadStopConfig(env, source.read);
  } catch (error) {
    expect(error).toBeInstanceOf(LifecycleConfigError);
    return error as LifecycleConfigError;
  }
  throw new Error('expected the stop configuration to be refused');
}

describe('the stop pass configuration', () => {
  it('gives the database URL from its file, the broker URL and the key path, and nothing else', () => {
    expect(loadStopConfig(STOP_VALID, files().read)).toEqual({
      databaseUrl: DATABASE_URL,
      brokerUrl: 'http://127.0.0.1:18080',
      brokerKeyFile: '/run/lifecycle/broker-signing-key',
    });
  });

  it('needs no mail, owner or estate setting: a stop is not held by a missing mail password file', () => {
    const noMail = files({ [PASSWORD_FILE]: '' });
    expect(() => loadStopConfig(STOP_VALID, noMail.read)).not.toThrow();
    expect(noMail.reads).toEqual([DATABASE_FILE]);
  });

  it.each([V.databaseUrlFile, V.brokerUrl, V.brokerKeyFile])(
    'refuses a missing %s, naming it',
    (name) => {
      const env: Record<string, string> = { ...STOP_VALID };
      delete env[name];
      expect(stopFailure(env).variables).toEqual([name]);
    }
  );

  it.each([
    [V.databaseUrlFile, 'relative/path'],
    [V.brokerUrl, 'ftp://broker.example.org'],
    [V.brokerUrl, 'http://user:pass@127.0.0.1:18080'],
    [V.brokerKeyFile, 'key'],
  ])('refuses %s = %j, naming it', (name, value) => {
    expect(stopFailure({ ...STOP_VALID, [name]: value }).variables).toEqual([name]);
  });

  it('refuses a database file holding no database URL, naming the file variable', () => {
    expect(
      stopFailure(STOP_VALID, files({ [DATABASE_FILE]: 'mysql://db/portal' })).variables
    ).toEqual([V.databaseUrlFile]);
  });

  it('names every bad variable at once, and carries no value', () => {
    const error = stopFailure({
      [V.brokerUrl]: 'http://user:URL_SECRET_MARKER@127.0.0.1',
    });
    expect(error.variables).toEqual([V.databaseUrlFile, V.brokerUrl, V.brokerKeyFile]);
    const shown = `${error.message} ${JSON.stringify(error)} ${error.stack ?? ''}`;
    expect(shown).not.toContain('URL_SECRET_MARKER');
    expect(shown).not.toContain(DATABASE_URL);
    expect(shown).not.toContain(DATABASE_FILE);
  });
});
