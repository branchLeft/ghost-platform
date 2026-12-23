import { describe, expect, it } from 'vitest';
import { parseStorageGatewayConfig } from '../../src/storageGatewayConfig.js';

const good = {
  adminUrl: 'https://gateway.example.invalid:8444',
  caFile: '/etc/provisioning/gateway-ca.pem',
  keyFile: '/etc/provisioning/controller-ed25519.pem',
  uploadCeilingMib: 128,
};

function problemsOf(value: unknown): string[] {
  const problems: string[] = [];
  parseStorageGatewayConfig(value, problems);
  return problems;
}

describe('the storageGateway section', () => {
  it('accepts a whole section and returns the origin', () => {
    const problems: string[] = [];
    expect(parseStorageGatewayConfig(good, problems)).toEqual({
      ...good,
      adminUrl: 'https://gateway.example.invalid:8444',
    });
    expect(problems).toEqual([]);
  });

  it('refuses an address that is not https, or that carries a path', () => {
    expect(problemsOf({ ...good, adminUrl: 'http://gateway.example.invalid' })).toEqual([
      'storageGateway.adminUrl is not https',
    ]);
    expect(problemsOf({ ...good, adminUrl: 'https://gateway.example.invalid/admin' })).toEqual([
      'storageGateway.adminUrl has a path, query or fragment; give the origin only',
    ]);
  });

  it('names an unknown key, a relative path and an out-of-range ceiling', () => {
    const problems = problemsOf({
      ...good,
      extra: 1,
      caFile: 'relative-ca.pem',
      uploadCeilingMib: 0,
    });
    expect(problems).toContain('storageGateway has unknown keys: extra');
    expect(problems).toContain('storageGateway.caFile is not an absolute path');
    expect(problems.some((p) => p.startsWith('storageGateway.uploadCeilingMib'))).toBe(true);
  });

  it('accepts a ceiling at the whole-file limit and refuses one above it, naming the constant', () => {
    expect(problemsOf({ ...good, uploadCeilingMib: 128 })).toEqual([]);
    const above = problemsOf({ ...good, uploadCeilingMib: 129 });
    expect(above).toEqual([
      'storageGateway.uploadCeilingMib is above DEFAULT_UPLOAD_CEILING_MIB: a site would split a file the gateway refuses',
    ]);
  });

  it('is not an object when it is not one', () => {
    expect(problemsOf('x')).toEqual(['storageGateway is not an object']);
  });
});
