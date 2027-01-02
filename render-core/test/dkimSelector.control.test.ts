/**
 * Control case for the blog's sending identity.
 *
 * A message signed with a selector other than the one published in DNS must
 * fail DKIM verification, and a message signed with the descriptor's selector
 * must pass. The signer and the verifier here are a minimal RFC 6376 model
 * (relaxed canonicalisation, ed25519-sha256) over node:crypto. No key material
 * is committed: keys are generated in the test, and the "DNS" is a map built
 * from the one record a real publication would create.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const descriptor = JSON.parse(
  readFileSync(join(here, 'blog-tenant-ring', 'blog.descriptor.json'), 'utf-8')
) as { mail: { identity: { kind: string; domain: string; dkimSelector: string } } };

const DOMAIN = descriptor.mail.identity.domain;
/** The selector the descriptor names: the one a signed message must carry. */
const RIGHT_SELECTOR = descriptor.mail.identity.dkimSelector;
/** A label no record is published under, so a lookup for it finds nothing. */
const WRONG_SELECTOR = 'zz-wrong';

const CRLF = '\r\n';

/** RFC 6376 section 3.4.4 relaxed body canonicalisation. */
function relaxedBody(body: string): string {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length === 0 ? '' : lines.join(CRLF) + CRLF;
}

/** RFC 6376 section 3.4.2 relaxed header canonicalisation of one header. */
function relaxedHeader(name: string, value: string): string {
  return `${name.toLowerCase()}:${value
    .replace(/\r?\n[ \t]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()}`;
}

interface Message {
  headers: Array<{ name: string; value: string }>;
  body: string;
}

function parseMessage(raw: string): Message {
  const [head, ...rest] = raw.split(CRLF + CRLF);
  const headers = head.split(CRLF).reduce<Array<{ name: string; value: string }>>((acc, line) => {
    if (/^[ \t]/.test(line) && acc.length > 0) {
      acc[acc.length - 1].value += CRLF + line;
    } else {
      const colon = line.indexOf(':');
      acc.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
    }
    return acc;
  }, []);
  return { headers, body: rest.join(CRLF + CRLF) };
}

function tagsOf(value: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of value.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) tags.set(part.slice(0, eq).trim(), part.slice(eq + 1).replace(/\s+/g, ''));
  }
  return tags;
}

/** Sign `raw` as `selector._domainkey.domain` with an ed25519 key. */
function signMessage(raw: string, domain: string, selector: string, key: KeyObject): string {
  const bodyHash = createHash('sha256')
    .update(relaxedBody(parseMessage(raw).body))
    .digest('base64');
  const signedNames = ['from', 'to', 'subject'];
  const message = parseMessage(raw);
  const signedLines = signedNames.map((name) => {
    const header = message.headers.find((h) => h.name.toLowerCase() === name);
    return relaxedHeader(name, header?.value ?? '');
  });
  const unsigned = `DKIM-Signature: v=1; a=ed25519-sha256; c=relaxed/relaxed; d=${domain}; s=${selector}; h=${signedNames.join(':')}; bh=${bodyHash}; b=`;
  const data = [
    ...signedLines,
    relaxedHeader('DKIM-Signature', unsigned.slice('DKIM-Signature:'.length)),
  ].join(CRLF);
  const b = sign(null, Buffer.from(data), key).toString('base64');
  return `${unsigned}${b}${CRLF}${raw}`;
}

/** Verify the first DKIM-Signature against the key published at its own selector. */
function verifyMessage(raw: string, dns: Map<string, KeyObject>): boolean {
  const message = parseMessage(raw);
  const sigHeader = message.headers.find((h) => h.name.toLowerCase() === 'dkim-signature');
  if (sigHeader === undefined) return false;
  const tags = tagsOf(sigHeader.value);
  const selector = tags.get('s') ?? '';
  const domain = tags.get('d') ?? '';
  const key = dns.get(`${selector}._domainkey.${domain}`);
  if (key === undefined) return false;
  const bodyHash = createHash('sha256').update(relaxedBody(message.body)).digest('base64');
  if (bodyHash !== tags.get('bh')) return false;
  const signedNames = (tags.get('h') ?? '').split(':');
  const signedLines = signedNames.map((name) => {
    const header = message.headers.find((h) => h.name.toLowerCase() === name);
    return relaxedHeader(name, header?.value ?? '');
  });
  const withoutB = sigHeader.value.replace(/b=[^;]*$/, 'b=');
  const data = [...signedLines, relaxedHeader('DKIM-Signature', withoutB)].join(CRLF);
  return verify(null, Buffer.from(data), key, Buffer.from(tags.get('b') ?? '', 'base64'));
}

const MESSAGE = `From: noreply@${DOMAIN}${CRLF}To: member@example.net${CRLF}Subject: Sign-in link${CRLF}${CRLF}Hello.${CRLF}`;

const { privateKey, publicKey } = generateKeyPairSync('ed25519');

// The one record a real publication creates: the key at the descriptor's selector.
const PUBLISHED = new Map<string, KeyObject>([
  [`${RIGHT_SELECTOR}._domainkey.${DOMAIN}`, publicKey],
]);

describe('the blog signs with the selector its descriptor names', () => {
  it('the descriptor names a sending identity on its own domain', () => {
    expect(descriptor.mail.identity.kind).toBe('tenant');
    expect(DOMAIN).not.toBe('');
    expect(RIGHT_SELECTOR).not.toBe(WRONG_SELECTOR);
  });

  it('a message signed with the descriptor selector passes verification', () => {
    const signed = signMessage(MESSAGE, DOMAIN, RIGHT_SELECTOR, privateKey);
    expect(verifyMessage(signed, PUBLISHED)).toBe(true);
  });

  it('a message signed with a wrong selector fails verification', () => {
    const signed = signMessage(MESSAGE, DOMAIN, WRONG_SELECTOR, privateKey);
    expect(verifyMessage(signed, PUBLISHED)).toBe(false);
  });

  it('a message whose body changed after signing fails verification', () => {
    const signed = signMessage(MESSAGE, DOMAIN, RIGHT_SELECTOR, privateKey);
    expect(verifyMessage(signed.replace('Hello.', 'Goodbye.'), PUBLISHED)).toBe(false);
  });
});
