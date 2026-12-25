import { describe, expect, it } from 'vitest';
import { parseSshEntry } from '../../src/sshEntryConfig.js';
import { invalidSshSettings } from '../../src/sshEntryTransport.js';

const base = {
  keyFile: '/etc/controller/entry_key',
  knownHostsFile: '/etc/controller/known_hosts',
  jumpHops: [],
  target: { user: 'tenant-entry', host: 'app1.example.test' },
};
const store = {
  endpoint: 'https://objects.example.test',
  bucket: 'release-records',
  region: 'eu-west-2',
  credentialsFile: '/etc/controller/reader.credentials',
};
const releaseRecord = { store, trustedKeysFile: '/etc/controller/release-keys.pem' };
const inputs = { secretsFile: '/etc/controller/secrets', stackFile: '/etc/controller/stack' };

describe('releaseRecord settings', () => {
  it('a complete block is accepted', () => {
    expect(invalidSshSettings({ ...base, releaseRecord })).toEqual([]);
  });

  it('names each thing that is wrong, and nothing else', () => {
    expect(
      invalidSshSettings({ ...base, releaseRecord: 'x' as unknown as typeof releaseRecord })
    ).toEqual(['releaseRecord']);
    expect(
      invalidSshSettings({
        ...base,
        releaseRecord: { ...releaseRecord, trustedKeysFile: 'keys.pem' },
      })
    ).toEqual(['releaseRecord.trustedKeysFile']);
    expect(
      invalidSshSettings({
        ...base,
        releaseRecord: {
          ...releaseRecord,
          store: { ...store, endpoint: 'http://objects.example.test' },
        },
      })
    ).toEqual(['releaseRecord.store.endpoint']);
    expect(
      invalidSshSettings({
        ...base,
        releaseRecord: { ...releaseRecord, extra: 1 } as unknown as typeof releaseRecord,
      })
    ).toEqual(['releaseRecord has unknown keys: extra']);
  });

  it('is absent from the parsed settings unless configured: off means nothing is read', () => {
    const problems: string[] = [];
    const off = parseSshEntry({ ...base, inputs }, problems);
    expect(problems).toEqual([]);
    expect(off?.transport).not.toHaveProperty('releaseRecord');
    const on = parseSshEntry({ ...base, inputs, releaseRecord }, problems);
    expect(problems).toEqual([]);
    expect(on?.transport.releaseRecord).toEqual(releaseRecord);
  });
});
