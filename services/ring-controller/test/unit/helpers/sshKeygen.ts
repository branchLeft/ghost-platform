/**
 * The real `ssh-keygen`, driven the way the host's applier drives it
 * (`branchleft_promote.py`, `verify_signature`): the same arguments, the body on
 * standard input, a minimal environment. A test that checked the signature only
 * with this package's own verifier would pass whatever format it wrote.
 */
import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const HOST_PRINCIPAL = 'ring-controller';
export const HOST_NAMESPACE = 'branchleft-promotion-ledger';

/** The shape the `promote_host` role admits for the one key it trusts (vars/main.yml, `promote_host_key_pattern`). */
export const ROLE_KEY_PATTERN = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA[A-Za-z0-9+/]{44}$/;

const MINIMAL_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

export function makeScratch(prefix = 'ring-controller-sshkeygen-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function run(args: string[], input?: Buffer) {
  const result = spawnSync('ssh-keygen', args, { input, env: MINIMAL_ENV, timeout: 20_000 });
  if (result.error) throw result.error; // ssh-keygen missing is a failed test, never a skipped one
  return result;
}

/** Runs the host's check: true only when `ssh-keygen -Y verify` exits 0. */
export function hostVerifies(
  scratch: string,
  options: {
    body: string;
    signature: string;
    keyLine: string;
    namespace?: string;
    principal?: string;
  }
): boolean {
  mkdirSync(scratch, { recursive: true });
  const allowed = join(scratch, 'allowed_signers');
  const sig = join(scratch, 'ledger.sig');
  writeFileSync(allowed, `${HOST_PRINCIPAL} namespaces="${HOST_NAMESPACE}" ${options.keyLine}\n`);
  writeFileSync(sig, options.signature);
  const result = run(
    [
      '-Y',
      'verify',
      '-f',
      allowed,
      '-I',
      options.principal ?? HOST_PRINCIPAL,
      '-n',
      options.namespace ?? HOST_NAMESPACE,
      '-s',
      sig,
    ],
    Buffer.from(options.body, 'utf8')
  );
  return result.status === 0;
}

/** Makes an OpenSSH Ed25519 key with `ssh-keygen`, signs `body` with it, and returns what it made. */
export function signWithRealSshKeygen(
  scratch: string,
  body: string,
  namespace: string
): { signature: string; keyLine: string; publicKey: KeyObject } {
  const keyPath = join(scratch, 'real_key');
  const made = run(['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', keyPath]);
  if (made.status !== 0) throw new Error('ssh-keygen could not make a key');
  const messagePath = join(scratch, 'message');
  writeFileSync(messagePath, body);
  const signed = run(['-Y', 'sign', '-f', keyPath, '-n', namespace, messagePath]);
  if (signed.status !== 0) throw new Error('ssh-keygen could not sign');
  const keyLine = readFileSync(`${keyPath}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
  return {
    signature: readFileSync(`${messagePath}.sig`, 'utf8'),
    keyLine,
    publicKey: publicKeyFromLine(keyLine),
  };
}

/** The Node key for an `ssh-ed25519 <base64>` line: the last 32 bytes of the blob, in an SPKI wrapper. */
export function publicKeyFromLine(line: string): KeyObject {
  const blob = Buffer.from(line.split(' ')[1] as string, 'base64');
  const raw = blob.subarray(blob.length - 32);
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: 'der', type: 'spki' });
}
