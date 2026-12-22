import { describe, expect, it } from 'vitest';
import { RunConfigError, parseRunConfig } from '../../src/index.js';

// The whole configuration, through parseRunConfig: the section is read only there.
const KEY = '/etc/controller/entry_key';
const KNOWN = '/etc/controller/known_hosts';

const sshEntry = (): Record<string, unknown> => ({
  keyFile: KEY,
  knownHostsFile: KNOWN,
  sshConfigFile: '/etc/controller/ssh_config',
  jumpHops: [{ user: 'jumper', host: 'edge1.example.test' }],
  target: { user: 'tenant-entry', host: 'app1.example.test' },
  inputs: { secretsFile: '/etc/controller/secrets.json', stackFile: '/etc/controller/stack.json' },
  sshProgram: '/usr/bin/ssh',
});

const dbEntry = (): Record<string, unknown> => ({
  target: { user: 'tenantdb', host: 'db1.example.test' },
  handOverDir: '/var/lib/controller/hand-over',
});

const gateway = (): Record<string, unknown> => ({
  adminUrl: 'https://gateway.example.invalid:8444',
  caFile: '/etc/controller/gateway-ca.pem',
  keyFile: '/etc/controller/controller-ed25519.pem',
  uploadCeilingMib: 512,
});

const WHOLE = {
  stateFile: '/var/lib/controller/state.jsonl',
  approvalsFile: '/var/lib/controller/approvals.json',
  registerFile: '/var/lib/controller/register.json',
  hosts: {},
};

function problemsOf(value: unknown): readonly string[] {
  try {
    parseRunConfig(value);
  } catch (e) {
    if (e instanceof RunConfigError) return e.problems;
    throw e;
  }
  return [];
}

describe('parseRunConfig: the storageGateway section', () => {
  it('accepts a whole configuration with the section and returns it', () => {
    const config = parseRunConfig({
      ...WHOLE,
      sshEntry: sshEntry(),
      dbEntry: dbEntry(),
      storageGateway: gateway(),
    });
    expect(config.storageGateway).toEqual({
      adminUrl: 'https://gateway.example.invalid:8444',
      caFile: '/etc/controller/gateway-ca.pem',
      keyFile: '/etc/controller/controller-ed25519.pem',
      uploadCeilingMib: 512,
    });
  });

  it('is absent from the parsed configuration when the section is not given', () => {
    const config = parseRunConfig({ ...WHOLE, sshEntry: sshEntry(), dbEntry: dbEntry() });
    expect(config).not.toHaveProperty('storageGateway');
  });

  it('is refused by name without dbEntry, which holds its copies', () => {
    expect(problemsOf({ ...WHOLE, sshEntry: sshEntry(), storageGateway: gateway() })).toContain(
      'storageGateway needs dbEntry: its hand-over directory holds the gateway copies'
    );
  });

  it('is refused by name without sshEntry, which is the only way to ask the app host', () => {
    expect(problemsOf({ ...WHOLE, dbEntry: dbEntry(), storageGateway: gateway() })).toContain(
      'storageGateway needs sshEntry: the app host is asked whether a site already has its secrets before a media key is minted'
    );
  });

  it('lists its own problems with the others, by name', () => {
    const problems = problemsOf({
      ...WHOLE,
      hosts: { shell: { argv: ['/P'] } },
      sshEntry: sshEntry(),
      dbEntry: dbEntry(),
      storageGateway: { ...gateway(), adminUrl: 'http://gateway.example.invalid' },
    });
    expect(problems).toContain('hosts.shell is not an entry point');
    expect(problems).toContain('storageGateway.adminUrl is not https');
  });
});
