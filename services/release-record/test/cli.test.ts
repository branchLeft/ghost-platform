import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.ts';
import {
  HOLD_KEY,
  RECORD_KEY,
  TENANT_DIGEST,
  newKeyPair,
  payloadOf,
  tamperPayload,
} from './helpers.ts';

const keys = newKeyPair();
const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const root = mkdtempSync(join(tmpdir(), 'release-record-cli-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(argv: string[], env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, env, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

const SIGN_ARGS = (outDir: string): string[] => [
  'sign',
  '--ghost-version',
  'v6.66.0',
  '--image',
  `ghost-tenant=${TENANT_DIGEST}`,
  '--image',
  `drain-sidecar=sha256:${'b'.repeat(64)}`,
  '--release-notes-url',
  'https://github.com/TryGhost/Ghost/releases/tag/v6.66.0',
  '--accepted-at',
  '2026-12-03T10:15:00Z',
  '--out-dir',
  outDir,
];

describe('the command line', () => {
  it('signs a record into a file named for its object, then verifies it with the public key', () => {
    const dir = join(root, 'ok');
    const signedRun = run(SIGN_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(signedRun.code).toBe(0);
    expect(signedRun.out).toEqual([
      `object-key=${RECORD_KEY}`,
      `file=${join(dir, RECORD_KEY.split('/').pop() as string)}`,
    ]);

    const file = signedRun.out[1]?.slice('file='.length) as string;
    const verified = run(['verify', '--file', file, '--object-key', RECORD_KEY], {
      RELEASE_RECORD_PUBLIC_KEYS: publicPem,
    });
    expect(verified.code).toBe(0);
    expect(JSON.parse(verified.out[0] as string).ghostVersion).toBe('v6.66.0');
  });

  it('refuses a tampered file with exit 2 and names the reason', () => {
    const dir = join(root, 'tamper');
    const signedRun = run(SIGN_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem });
    const file = signedRun.out[1]?.slice('file='.length) as string;
    writeFileSync(
      file,
      tamperPayload(readFileSync(file, 'utf8'), (p) =>
        p.replace(TENANT_DIGEST, `sha256:${'c'.repeat(64)}`)
      )
    );
    const verified = run(['verify', '--file', file, '--object-key', RECORD_KEY], {
      RELEASE_RECORD_PUBLIC_KEYS: publicPem,
    });
    expect(verified.code).toBe(2);
    expect(verified.err[0]).toMatch(/refused \(bad-signature\)/);
    expect(verified.out).toEqual([]);
  });

  it('refuses a file signed by a key it does not trust', () => {
    const dir = join(root, 'stranger');
    const stranger = newKeyPair();
    const signedRun = run(SIGN_ARGS(dir), {
      RELEASE_RECORD_SIGNING_KEY: stranger.privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString(),
    });
    const file = signedRun.out[1]?.slice('file='.length) as string;
    expect(
      run(['verify', '--file', file, '--object-key', RECORD_KEY], {
        RELEASE_RECORD_PUBLIC_KEYS: publicPem,
      }).code
    ).toBe(2);
  });

  it('trusts more than one public key when given them together', () => {
    const dir = join(root, 'rotation');
    const stranger = newKeyPair();
    const signedRun = run(SIGN_ARGS(dir), {
      RELEASE_RECORD_SIGNING_KEY: stranger.privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString(),
    });
    const file = signedRun.out[1]?.slice('file='.length) as string;
    const both = `${publicPem}\n${stranger.publicKey.export({ type: 'spki', format: 'pem' }).toString()}`;
    expect(
      run(['verify', '--file', file, '--object-key', RECORD_KEY], {
        RELEASE_RECORD_PUBLIC_KEYS: both,
      }).code
    ).toBe(0);
  });

  it('never overwrites a file that is already there', () => {
    const dir = join(root, 'twice');
    expect(run(SIGN_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem }).code).toBe(0);
    const second = run(SIGN_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(second.code).toBe(1);
  });

  it('refuses to sign an invalid record, and says why without printing the key', () => {
    const args = SIGN_ARGS(join(root, 'bad')).map((a) => (a === 'v6.66.0' ? 'latest' : a));
    const result = run(args, { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(/ghostVersion/);
    expect(result.err.join('\n')).not.toContain('PRIVATE KEY');
  });

  it('refuses to sign without a key, or with a key that is not a key, or with an image that is not name=digest', () => {
    expect(run(SIGN_ARGS(join(root, 'nokey')), {}).code).toBe(1);
    const garbage = run(SIGN_ARGS(join(root, 'garbage')), {
      RELEASE_RECORD_SIGNING_KEY: 'garbage',
    });
    expect(garbage.code).toBe(1);
    expect(garbage.err.join('\n')).not.toContain('garbage\n');
    const noName = SIGN_ARGS(join(root, 'noname')).map((a) =>
      a.startsWith('ghost-tenant=') ? 'sha256:abc' : a
    );
    expect(run(noName, { RELEASE_RECORD_SIGNING_KEY: privatePem }).code).toBe(1);
    const twice = [...SIGN_ARGS(join(root, 'dup')), '--image', `ghost-tenant=${TENANT_DIGEST}`];
    expect(run(twice, { RELEASE_RECORD_SIGNING_KEY: privatePem }).code).toBe(1);
  });

  it('refuses to verify without the inputs, with no public key, or with a private key given as the trusted key', () => {
    expect(run(['verify'], {}).code).toBe(1);
    expect(
      run(['verify', '--file', 'x', '--object-key', 'y'], { RELEASE_RECORD_PUBLIC_KEYS: 'none' })
        .code
    ).toBe(1);
    const asTrusted = run(['verify', '--file', 'x', '--object-key', 'y'], {
      RELEASE_RECORD_PUBLIC_KEYS: privatePem,
    });
    expect(asTrusted.code).toBe(1);
  });

  it('stamps the time itself when none is given', () => {
    const args = SIGN_ARGS(join(root, 'clock')).filter(
      (a, i, all) => a !== '--accepted-at' && all[i - 1] !== '--accepted-at'
    );
    const result = run(args, { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(result.code).toBe(0);
    const file = result.out[1]?.slice('file='.length) as string;
    expect(JSON.parse(payloadOf(readFileSync(file, 'utf8'))).acceptedAt).toMatch(
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$/
    );
  });

  it('refuses a trusted key that is not an Ed25519 public key', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const result = run(['verify', '--file', 'x', '--object-key', 'y'], {
      RELEASE_RECORD_PUBLIC_KEYS: pem,
    });
    expect(result.code).toBe(1);
    expect(result.err[0]).toMatch(/not usable/);
  });

  it('reports a usage error, not a crash, for an unknown option or a file that is not there', () => {
    expect(run(['sign', '--nope'], { RELEASE_RECORD_SIGNING_KEY: privatePem }).code).toBe(1);
    const missing = run(
      ['verify', '--file', join(root, 'absent.json'), '--object-key', RECORD_KEY],
      {
        RELEASE_RECORD_PUBLIC_KEYS: publicPem,
      }
    );
    expect(missing.code).toBe(1);
  });

  it('prints usage for an unknown command and for no command', () => {
    expect(run(['nope'], {}).code).toBe(1);
    expect(run([], {}).code).toBe(1);
  });

  it('signs a record the writer reads back identically', () => {
    const dir = join(root, 'readback');
    const signedRun = run(SIGN_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem });
    const file = signedRun.out[1]?.slice('file='.length) as string;
    expect(JSON.parse(payloadOf(readFileSync(file, 'utf8'))).acceptedAt).toBe(
      '2026-12-03T10:15:00Z'
    );
  });
});

describe('the command line, run by Node itself on its type stripping', () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');

  it('signs and verifies with nothing installed but Node', () => {
    const dir = join(root, 'node-run');
    const signedRun = spawnSync(process.execPath, [cli, ...SIGN_ARGS(dir)], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', RELEASE_RECORD_SIGNING_KEY: privatePem },
    });
    expect(signedRun.status).toBe(0);
    const file = signedRun.stdout.split('\n')[1]?.slice('file='.length) as string;
    const verified = spawnSync(
      process.execPath,
      [cli, 'verify', '--file', file, '--object-key', RECORD_KEY],
      {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', RELEASE_RECORD_PUBLIC_KEYS: publicPem },
      }
    );
    expect(verified.status).toBe(0);
    writeFileSync(
      file,
      tamperPayload(readFileSync(file, 'utf8'), (p) => p.replace('v6.66.0', 'v6.67.0'))
    );
    const refused = spawnSync(
      process.execPath,
      [cli, 'verify', '--file', file, '--object-key', RECORD_KEY],
      {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', RELEASE_RECORD_PUBLIC_KEYS: publicPem },
      }
    );
    expect(refused.status).toBe(2);
  });
});

const HOLD_ARGS = (outDir: string): string[] => [
  'sign-hold',
  '--ghost-version',
  'v6.66.0',
  '--from-version',
  'v6.65.0',
  '--image',
  `ghost-tenant=${TENANT_DIGEST}`,
  '--release-notes-url',
  'https://github.com/TryGhost/Ghost/releases/tag/v6.66.0',
  '--held-at',
  '2026-12-03T10:15:00Z',
  '--out-dir',
  outDir,
];

describe('the command line, for a consent hold', () => {
  it('signs a hold into a file named for its object under the holds folder, then verifies it', () => {
    const dir = join(root, 'hold-ok');
    const signedRun = run(HOLD_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(signedRun.code).toBe(0);
    expect(signedRun.out).toEqual([
      `object-key=${HOLD_KEY}`,
      `file=${join(dir, HOLD_KEY.split('/').pop() as string)}`,
    ]);
    const file = signedRun.out[1]?.slice('file='.length) as string;
    const verified = run(['verify-hold', '--file', file, '--object-key', HOLD_KEY], {
      RELEASE_RECORD_PUBLIC_KEYS: publicPem,
    });
    expect(verified.code).toBe(0);
    expect(JSON.parse(verified.out[0] as string)).toMatchObject({
      schema: 'release-consent-hold/v1',
      fromVersion: 'v6.65.0',
    });
  });

  it('a hold is not accepted by verify, and a release is not accepted by verify-hold', () => {
    const holdFile = (
      run(HOLD_ARGS(join(root, 'hold-cross')), { RELEASE_RECORD_SIGNING_KEY: privatePem })
        .out[1] as string
    ).slice('file='.length);
    const releaseFile = (
      run(SIGN_ARGS(join(root, 'release-cross')), { RELEASE_RECORD_SIGNING_KEY: privatePem })
        .out[1] as string
    ).slice('file='.length);
    const env = { RELEASE_RECORD_PUBLIC_KEYS: publicPem };
    const asRelease = run(['verify', '--file', holdFile, '--object-key', HOLD_KEY], env);
    expect(asRelease.code).toBe(2);
    expect(asRelease.err[0]).toMatch(/unknown-format/);
    const asHold = run(['verify-hold', '--file', releaseFile, '--object-key', RECORD_KEY], env);
    expect(asHold.code).toBe(2);
    expect(asHold.err[0]).toMatch(/unknown-format/);
  });

  it('refuses a tampered hold with exit 2', () => {
    const dir = join(root, 'hold-tamper');
    const file = (
      run(HOLD_ARGS(dir), { RELEASE_RECORD_SIGNING_KEY: privatePem }).out[1] as string
    ).slice('file='.length);
    writeFileSync(
      file,
      tamperPayload(readFileSync(file, 'utf8'), (p) => p.replace('v6.65.0', 'v6.64.0'))
    );
    const verified = run(['verify-hold', '--file', file, '--object-key', HOLD_KEY], {
      RELEASE_RECORD_PUBLIC_KEYS: publicPem,
    });
    expect(verified.code).toBe(2);
    expect(verified.err[0]).toMatch(/refused \(bad-signature\)/);
  });

  it('refuses to sign an invalid hold, or one that is missing its from-version', () => {
    const noFrom = HOLD_ARGS(join(root, 'hold-nofrom')).filter(
      (a, i, all) => a !== '--from-version' && all[i - 1] !== '--from-version'
    );
    const result = run(noFrom, { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(/fromVersion/);
  });

  it('keeps each kind to its own options', () => {
    const env = { RELEASE_RECORD_SIGNING_KEY: privatePem };
    const holdWithAccepted = [
      ...HOLD_ARGS(join(root, 'hold-foreign')),
      '--accepted-at',
      '2026-12-03T10:15:00Z',
    ];
    expect(run(holdWithAccepted, env).code).toBe(1);
    const releaseWithFrom = [
      ...SIGN_ARGS(join(root, 'release-foreign')),
      '--from-version',
      'v6.65.0',
    ];
    expect(run(releaseWithFrom, env).code).toBe(1);
    const releaseWithHeld = [
      ...SIGN_ARGS(join(root, 'release-foreign2')),
      '--held-at',
      '2026-12-03T10:15:00Z',
    ];
    expect(run(releaseWithHeld, env).code).toBe(1);
  });

  it('stamps the time itself when none is given', () => {
    const args = HOLD_ARGS(join(root, 'hold-clock')).filter(
      (a, i, all) => a !== '--held-at' && all[i - 1] !== '--held-at'
    );
    const result = run(args, { RELEASE_RECORD_SIGNING_KEY: privatePem });
    expect(result.code).toBe(0);
    const file = result.out[1]?.slice('file='.length) as string;
    expect(JSON.parse(payloadOf(readFileSync(file, 'utf8'))).heldAt).toMatch(
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$/
    );
  });

  it('signs and verifies a hold with nothing installed but Node', () => {
    const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
    const signedRun = spawnSync(process.execPath, [cli, ...HOLD_ARGS(join(root, 'hold-node'))], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', RELEASE_RECORD_SIGNING_KEY: privatePem },
    });
    expect(signedRun.status).toBe(0);
    const file = signedRun.stdout.split('\n')[1]?.slice('file='.length) as string;
    const verified = spawnSync(
      process.execPath,
      [cli, 'verify-hold', '--file', file, '--object-key', HOLD_KEY],
      {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', RELEASE_RECORD_PUBLIC_KEYS: publicPem },
      }
    );
    expect(verified.status).toBe(0);
  });
});
