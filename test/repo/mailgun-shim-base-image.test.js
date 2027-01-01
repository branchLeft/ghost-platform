// Guards the shape of services/mailgun-shim/Dockerfile's base image: the FROM
// line is the node alpine base, pinned by a sha256 digest. It does not pin
// which digest. The image scan gate scans the image that ships, so a digest
// bump (for example from Dependabot) changes the pin without failing this test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DOCKERFILE = path.join(
  import.meta.dirname,
  '..',
  '..',
  'services',
  'mailgun-shim',
  'Dockerfile'
);

function fromLines(text) {
  return text
    .split('\n')
    .filter((line) => /^FROM\s/.test(line))
    .map((line) => line.replace(/^FROM\s+/, '').trim());
}

test('mailgun-shim base image is the node alpine base pinned by a sha256 digest', () => {
  const froms = fromLines(fs.readFileSync(DOCKERFILE, 'utf8'));
  assert.equal(froms.length, 1, 'expected exactly one FROM line');
  assert.match(froms[0], /^node:[0-9.]+-alpine[0-9.]*@sha256:[0-9a-f]{64}$/);
});

// Alpine's newest OpenSSL (3.5.9-r1) has five high findings with no fix, so the
// image scan blocks libcrypto3 and libssl3 for as long as they are installed.
// Node's musl build carries its own OpenSSL, so the Dockerfile removes them with
// the only packages that need them (apk-tools, libapk, ssl_client), in the layer
// that upgrades zlib. It must not go back to upgrading them: that cannot fix them.
test('mailgun-shim Dockerfile removes the OpenSSL packages the image scan flags', () => {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  assert.match(text, /^RUN apk upgrade --no-cache zlib busybox busybox-binsh \\$/m);
  assert.match(text, /^ && apk del --no-cache apk-tools libapk ssl_client libssl3 libcrypto3$/m);
  assert.doesNotMatch(text, /apk upgrade[^\n]*(libcrypto3|libssl3)/);
});

// The removal and `pnpm prune --prod` are only safe if the built image still
// loads the service's modules and its native database driver, so the build
// proves it.
test('mailgun-shim Dockerfile loads the service modules before it ships', () => {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  assert.match(text, /^RUN node --input-type=module -e ".*mailgunFields\.js.*better-sqlite3.*"$/m);
  assert.ok(
    text.indexOf('pnpm prune --prod') < text.indexOf('--input-type=module'),
    'the smoke step must run after the dev dependencies are pruned'
  );
});

// Standards CON-4 reads a numeric non-root user and CON-14 a HEALTHCHECK in the
// final stage; the gate fails the Standards job on a Dockerfile that has neither.
test('mailgun-shim Dockerfile runs as a numeric user and declares a health check', () => {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  assert.match(text, /^USER 1000$/m);
  assert.match(text, /^HEALTHCHECK .*\\\n\s+CMD \[.*\/healthz.*\]$/m);
});
