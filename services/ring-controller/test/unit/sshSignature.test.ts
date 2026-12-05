import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SshSignatureError,
  assertSshSignature,
  isSshSignature,
  signSshSignature,
  sshPublicKeyLine,
} from '../../src/sshSignature.js';
import {
  HOST_NAMESPACE,
  ROLE_KEY_PATTERN,
  hostVerifies,
  makeScratch,
  publicKeyFromLine,
  signWithRealSshKeygen,
} from './helpers/sshKeygen.js';

const BODY = '{"v":1,"seq":1}';
const scratches: string[] = [];
function scratch(): string {
  const dir = makeScratch();
  scratches.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function refusal(action: () => void): string {
  try {
    action();
  } catch (error) {
    if (error instanceof SshSignatureError) return error.code;
    throw error;
  }
  return 'accepted';
}

describe('a signature made here, checked by the real ssh-keygen', () => {
  const keys = generateKeyPairSync('ed25519');
  const keyLine = sshPublicKeyLine(keys.publicKey);
  const signature = signSshSignature(Buffer.from(BODY), keys.privateKey, HOST_NAMESPACE);

  it('is accepted with the host arguments', () => {
    expect(hostVerifies(scratch(), { body: BODY, signature, keyLine })).toBe(true);
  });

  it('is refused for a changed body', () => {
    expect(hostVerifies(scratch(), { body: `${BODY} `, signature, keyLine })).toBe(false);
  });

  it('is refused in another namespace', () => {
    expect(hostVerifies(scratch(), { body: BODY, signature, keyLine, namespace: 'git' })).toBe(
      false
    );
  });

  it('is refused for another key', () => {
    const other = sshPublicKeyLine(generateKeyPairSync('ed25519').publicKey);
    expect(hostVerifies(scratch(), { body: BODY, signature, keyLine: other })).toBe(false);
  });

  it('made in another namespace is refused by the host in the ledger namespace', () => {
    const wrong = signSshSignature(Buffer.from(BODY), keys.privateKey, 'git');
    expect(hostVerifies(scratch(), { body: BODY, signature: wrong, keyLine })).toBe(false);
  });

  it('gives a key line the promote_host role admits', () => {
    expect(keyLine).toMatch(ROLE_KEY_PATTERN);
  });
});

describe('a signature made by the real ssh-keygen, checked here', () => {
  it('is accepted, and refused for a changed body, another namespace and another key', () => {
    const made = signWithRealSshKeygen(scratch(), BODY, HOST_NAMESPACE);
    expect(isSshSignature(Buffer.from(BODY), made.signature, made.publicKey, HOST_NAMESPACE)).toBe(
      true
    );
    expect(
      refusal(() =>
        assertSshSignature(Buffer.from(`${BODY} `), made.signature, made.publicKey, HOST_NAMESPACE)
      )
    ).toBe('bad-signature');
    expect(
      refusal(() => assertSshSignature(Buffer.from(BODY), made.signature, made.publicKey, 'git'))
    ).toBe('wrong-namespace');
    const other = generateKeyPairSync('ed25519').publicKey;
    expect(
      refusal(() => assertSshSignature(Buffer.from(BODY), made.signature, other, HOST_NAMESPACE))
    ).toBe('wrong-key');
  });

  it('and the key line round-trips through the Node key', () => {
    const made = signWithRealSshKeygen(scratch(), BODY, HOST_NAMESPACE);
    expect(sshPublicKeyLine(publicKeyFromLine(made.keyLine))).toBe(made.keyLine);
  });
});

describe('a malformed envelope is refused, never thrown as anything else', () => {
  const keys = generateKeyPairSync('ed25519');
  const good = signSshSignature(Buffer.from(BODY), keys.privateKey, HOST_NAMESPACE);
  const check = (armoured: string) =>
    refusal(() => assertSshSignature(Buffer.from(BODY), armoured, keys.publicKey, HOST_NAMESPACE));

  it('refuses an empty string, no armour, a truncated body and trailing bytes', () => {
    expect(check('')).toBe('malformed');
    expect(check(good.replace('-----BEGIN SSH SIGNATURE-----\n', ''))).toBe('malformed');
    const lines = good.split('\n');
    expect(check([lines[0], lines[1], lines[lines.length - 2]].join('\n') + '\n')).toBe(
      'malformed'
    );
    const middle = lines.slice(1, -2).join('') + 'AAAA';
    expect(check(`${lines[0]}\n${middle}\n${lines[lines.length - 2]}\n`)).toBe('malformed');
  });

  it('refuses text that is not base64 inside the armour', () => {
    expect(check(good.replace(/\n[A-Za-z0-9+/]/, '\n!'))).toBe('malformed');
  });

  it('refuses an oversized input without parsing it', () => {
    expect(check('A'.repeat(10_000))).toBe('malformed');
  });
});

describe('keys and namespaces', () => {
  it('refuses a key that is not Ed25519, and a bad namespace', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(refusal(() => signSshSignature(Buffer.from(BODY), rsa.privateKey, HOST_NAMESPACE))).toBe(
      'not-an-ed25519-key'
    );
    expect(refusal(() => sshPublicKeyLine(rsa.publicKey))).toBe('not-an-ed25519-key');
    const ed = generateKeyPairSync('ed25519');
    expect(refusal(() => signSshSignature(Buffer.from(BODY), ed.privateKey, 'a b'))).toBe(
      'bad-namespace'
    );
  });
});
