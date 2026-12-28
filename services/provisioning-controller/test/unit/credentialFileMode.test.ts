import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { credentialFileAdmissible, fileCredentials } from '../../src/service/credentials.js';

const OWNER = 'TEST-OWNER-CREDENTIAL-0123456789';
const KEY = 'ab'.repeat(32);
const self = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
const regular = (mode: number, uid = self.uid, gid = self.gid) => ({
  isFile: () => true,
  mode: 0o100000 | mode,
  uid,
  gid,
});
const controller = { uid: 1000, gid: 1000 };

let dir: string;
let ownerFile: string;
let keyFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'provisioning-credentials-'));
  ownerFile = join(dir, 'owner');
  keyFile = join(dir, 'tenant-key');
  writeFileSync(keyFile, `${KEY}\n`);
  chmodSync(keyFile, 0o600);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The owner credential the controller ends up holding, and the problem it reports, for one owner file. */
function ownerAs(): { owner: string; problems: (string | undefined)[] } {
  const problems: (string | undefined)[] = [];
  const credentials = fileCredentials(
    ownerFile,
    keyFile,
    () => [],
    (problem) => problems.push(problem)
  );
  return { owner: credentials.owner, problems };
}

describe('the owner credential file is read only when only its owner can read it', () => {
  it('accepts an owner-only file of the controller user', () => {
    writeFileSync(ownerFile, `${OWNER}\n`);
    chmodSync(ownerFile, 0o600);
    const read = ownerAs();
    expect(read.owner).toBe(OWNER);
    expect(read.problems).toEqual([]);
  });

  it('refuses a group-readable file', () => {
    writeFileSync(ownerFile, `${OWNER}\n`);
    chmodSync(ownerFile, 0o640);
    const read = ownerAs();
    expect(read.owner).not.toBe(OWNER);
    expect(read.problems).toEqual(['owner-credential-unreadable']);
  });

  it('refuses a file readable by others', () => {
    writeFileSync(ownerFile, `${OWNER}\n`);
    chmodSync(ownerFile, 0o644);
    const read = ownerAs();
    expect(read.owner).not.toBe(OWNER);
    expect(read.problems).toEqual(['owner-credential-unreadable']);
  });

  it('refuses a symlink, even one to a correctly moded file', () => {
    const target = join(dir, 'real-owner');
    writeFileSync(target, `${OWNER}\n`);
    chmodSync(target, 0o600);
    symlinkSync(target, ownerFile);
    const read = ownerAs();
    expect(read.owner).not.toBe(OWNER);
    expect(read.problems).toEqual(['owner-credential-unreadable']);
  });
});

describe('the tenant key file is read only when only its owner can read it', () => {
  it('refuses a tenant key readable by others, and reports it as the key', () => {
    writeFileSync(ownerFile, `${OWNER}\n`);
    chmodSync(ownerFile, 0o600);
    chmodSync(keyFile, 0o644);
    const read = ownerAs();
    expect(read.owner).not.toBe(OWNER);
    expect(read.problems).toEqual(['tenant-key-unreadable']);
  });
});

describe('the deployed shape passes the check', () => {
  // ansible/roles/control_plane writes both files root:1000 0440; the controller runs as uid 1000, gid 1000.
  it('accepts root:1000 mode 0440 for a controller running as 1000:1000', () => {
    expect(credentialFileAdmissible(regular(0o440, 0, 1000), controller)).toBe(true);
  });

  it('accepts a 0600 file owned by the controller user', () => {
    expect(credentialFileAdmissible(regular(0o600, 1000, 1000), controller)).toBe(true);
  });

  it('refuses 0440 whose group is not the controller group', () => {
    expect(credentialFileAdmissible(regular(0o440, 0, 2000), controller)).toBe(false);
  });

  it('refuses a file owned by another user', () => {
    expect(credentialFileAdmissible(regular(0o600, 2000, 1000), controller)).toBe(false);
  });

  it('refuses a group-readable 0640 and a writable file', () => {
    expect(credentialFileAdmissible(regular(0o640, 0, 1000), controller)).toBe(false);
    expect(credentialFileAdmissible(regular(0o660, 0, 1000), controller)).toBe(false);
  });

  it('refuses a path that is not a regular file', () => {
    const notFile = { ...regular(0o600, 1000, 1000), isFile: () => false };
    expect(credentialFileAdmissible(notFile, controller)).toBe(false);
  });
});
