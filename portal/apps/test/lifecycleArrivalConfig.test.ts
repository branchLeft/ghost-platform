import { describe, expect, it } from 'vitest';
import {
  LIFECYCLE_VARIABLES as V,
  LifecycleConfigError,
  loadLifecycleConfig,
} from '../src/lifecycle/config.js';

const DATABASE_FILE = '/run/lifecycle/database-url';
const PASSWORD_FILE = '/run/lifecycle/smtp-password';
const LIST_FILE = '/run/lifecycle/arrival-accounts';
const DATABASE_URL = 'postgres://provisioner-login:DB_SECRET_MARKER@db:5432/portal';
const SENDER = 'sender@example.org';
const TRIAL = 'https://trial.example.org/start';
const ACCOUNTS_VALUE = 'ACCOUNTS_VALUE_MARKER';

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

/** Serves the credential files and the list file, and counts each read. */
function files(list: string | undefined = 'Listed@Example.com\n') {
  const contents: Record<string, string> = {
    [DATABASE_FILE]: `${DATABASE_URL}\n`,
    [PASSWORD_FILE]: 'SMTP_SECRET_MARKER\n',
  };
  if (list !== undefined) contents[LIST_FILE] = list;
  const reads: string[] = [];
  return {
    reads,
    read(path: string): string {
      reads.push(path);
      const content = contents[path];
      if (content === undefined) throw new Error(`ENOENT ${path}`);
      return content;
    },
  };
}

function failure(env: Record<string, string | undefined>): LifecycleConfigError {
  try {
    loadLifecycleConfig(env, files().read);
  } catch (error) {
    expect(error).toBeInstanceOf(LifecycleConfigError);
    return error as LifecycleConfigError;
  }
  throw new Error('expected the configuration to be refused');
}

describe('the arrival settings, unset', () => {
  it('leaves the worker as it was: nobody is accepted and no trial page is named', () => {
    const config = loadLifecycleConfig(VALID, files().read);
    expect(config.arrivalAccepts).toBeUndefined();
    expect(config.trialPageUrl).toBeUndefined();
  });

  it('treats an empty LIFECYCLE_ARRIVAL_ACCOUNTS as nobody', () => {
    const config = loadLifecycleConfig({ ...VALID, [V.arrivalAccounts]: '' }, files().read);
    expect(config.arrivalAccepts).toBeUndefined();
  });
});

describe('LIFECYCLE_ARRIVAL_ACCOUNTS = everyone', () => {
  it('accepts any address and names the trial page', () => {
    const config = loadLifecycleConfig(
      { ...VALID, [V.arrivalAccounts]: 'everyone', [V.trialPageUrl]: TRIAL },
      files().read
    );
    expect(config.arrivalAccepts?.('anyone@example.net')).toBe(true);
    expect(config.trialPageUrl).toBe(TRIAL);
  });

  it('refuses a start without the trial page, and names only that variable', () => {
    const error = failure({ ...VALID, [V.arrivalAccounts]: 'everyone' });
    expect(error.variables).toEqual([V.trialPageUrl]);
  });
});

describe('trusted pictures: the approved list only', () => {
  it('gives trusted pictures to a listed address, and to no other', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files('listed@example.com\n').read
    );
    expect(config.trustedPicturesAccepts?.('LISTED@example.com')).toBe(true);
    expect(config.trustedPicturesAccepts?.('unlisted@example.com')).toBe(false);
  });

  it('gives trusted pictures to a listed person+tag address exactly like any other, and to no base or other tag', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files('person+tag@example.com\n').read
    );
    expect(config.trustedPicturesAccepts?.('person+tag@example.com')).toBe(true);
    expect(config.trustedPicturesAccepts?.('PERSON+TAG@example.com')).toBe(true);
    expect(config.trustedPicturesAccepts?.('person@example.com')).toBe(false);
    expect(config.trustedPicturesAccepts?.('person+other@example.com')).toBe(false);
    expect(config.trustedPicturesAccepts?.('person+tag+tag@example.com')).toBe(false);
  });

  it('gives no trusted pictures to the plus-tagged form of a listed base address', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files('listed@example.com\n').read
    );
    expect(config.trustedPicturesAccepts?.('listed+signup@example.com')).toBe(false);
    expect(config.trustedPicturesAccepts?.('listed+other@example.com')).toBe(false);
  });

  it('gives nobody trusted pictures when the list is empty', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files('').read
    );
    expect(config.trustedPicturesAccepts?.('anyone@example.net')).toBe(false);
  });

  it('gives nobody trusted pictures when the setting is unset', () => {
    const config = loadLifecycleConfig(VALID, files().read);
    expect(config.trustedPicturesAccepts).toBeUndefined();
  });

  it('never gives trusted pictures under everyone, though arrival mail goes to anyone', () => {
    const config = loadLifecycleConfig(
      { ...VALID, [V.arrivalAccounts]: 'everyone', [V.trialPageUrl]: TRIAL },
      files().read
    );
    expect(config.arrivalAccepts?.('anyone@example.net')).toBe(true);
    expect(config.trustedPicturesAccepts).toBeUndefined();
  });
});

describe('LIFECYCLE_ARRIVAL_ACCOUNTS = listed', () => {
  it('reads the list file once and accepts only the listed addresses, in lower case', () => {
    const source = files('Listed@Example.com\n  other@example.org  \n');
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      source.read
    );
    expect(config.arrivalAccepts?.('listed@example.com')).toBe(true);
    expect(config.arrivalAccepts?.('other@example.org')).toBe(true);
    expect(config.arrivalAccepts?.('unlisted@example.com')).toBe(false);
    expect(source.reads.filter((path) => path === LIST_FILE)).toHaveLength(1);
  });

  it('accepts a listed person+tag address exactly like any other, and no tag on a listed base', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files('person+tag@example.com\n').read
    );
    expect(config.arrivalAccepts?.('person+tag@example.com')).toBe(true);
    expect(config.arrivalAccepts?.('person@example.com')).toBe(false);
    expect(config.arrivalAccepts?.('person+other@example.com')).toBe(false);
  });

  it.each([
    ['an empty list file', ''],
    ['a list file of only blank lines', '\n   \n\n'],
  ])('with %s, accepts nobody and the worker still starts', (_name, list) => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files(list).read
    );
    expect(config.arrivalAccepts).toBeDefined();
    expect(config.arrivalAccepts?.('anyone@example.net')).toBe(false);
    expect(config.arrivalAccepts?.('')).toBe(false);
  });

  it('compares case-blind: a capital letter in the typed address still matches the listed one', () => {
    const config = loadLifecycleConfig(
      {
        ...VALID,
        [V.arrivalAccounts]: 'listed',
        [V.arrivalAccountListFile]: LIST_FILE,
        [V.trialPageUrl]: TRIAL,
      },
      files('listed@example.com\n').read
    );
    expect(config.arrivalAccepts?.('LISTED@Example.COM')).toBe(true);
    expect(config.arrivalAccepts?.('Listed@example.com')).toBe(true);
  });

  it('refuses a missing list file, naming only the list variable', () => {
    const error = failure({ ...VALID, [V.arrivalAccounts]: 'listed', [V.trialPageUrl]: TRIAL });
    expect(error.variables).toEqual([V.arrivalAccountListFile]);
  });

  it('refuses a relative list file path, even one that can be read', () => {
    const env = {
      ...VALID,
      [V.arrivalAccounts]: 'listed',
      [V.arrivalAccountListFile]: 'relative/list.txt',
      [V.trialPageUrl]: TRIAL,
    };
    const read = (path: string): string =>
      path === 'relative/list.txt' ? 'listed@example.com\n' : files().read(path);
    expect(() => loadLifecycleConfig(env, read)).toThrow(V.arrivalAccountListFile);
  });

  it('refuses an unreadable list file, and the message carries no path', () => {
    const error = failure({
      ...VALID,
      [V.arrivalAccounts]: 'listed',
      [V.arrivalAccountListFile]: '/run/lifecycle/not-there',
      [V.trialPageUrl]: TRIAL,
    });
    expect(error.variables).toEqual([V.arrivalAccountListFile]);
    expect(error.message).not.toContain('not-there');
  });
});

describe('LIFECYCLE_ARRIVAL_ACCOUNTS with a wrong value', () => {
  it('refuses any other value, naming the variable and never the value', () => {
    const error = failure({
      ...VALID,
      [V.arrivalAccounts]: ACCOUNTS_VALUE,
      [V.trialPageUrl]: TRIAL,
    });
    expect(error.variables).toEqual([V.arrivalAccounts]);
    expect(error.message).not.toContain(ACCOUNTS_VALUE);
  });
});

describe('LIFECYCLE_TRIAL_PAGE_URL', () => {
  it.each([
    ['plain http', 'http://trial.example.org/start'],
    ['a user name and password', 'https://user:secret@trial.example.org/start'],
    ['a query', 'https://trial.example.org/start?x=1'],
    ['a fragment', 'https://trial.example.org/start#top'],
    ['a space', 'https://trial.example.org/a b'],
    ['not a URL', 'trial page'],
  ])('refuses %s, naming the variable and never the value', (_name, value) => {
    const error = failure({ ...VALID, [V.arrivalAccounts]: 'everyone', [V.trialPageUrl]: value });
    expect(error.variables).toEqual([V.trialPageUrl]);
    expect(error.message).not.toContain(value);
  });
});
