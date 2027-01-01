// The Ghost image's HEALTHCHECK and render-core's compose healthcheck probe the
// same Ghost. With an https `url` Ghost answers a probe without
// X-Forwarded-Proto: https with a redirect, so the two must send the same header
// and reach the same port on the loopback address. This test keeps them agreed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
const compose = fs.readFileSync(path.join(ROOT, 'render-core', 'src', 'compose.ts'), 'utf8');

const imageProbe = dockerfile.match(/^\s*CMD wget [^\n]*\|\| exit 1$/m)?.[0] ?? '';
const composeHeader = compose.match(/const HEALTHCHECK_FORWARDED_PROTO = '([^']+)';/)?.[1];
const composePort = compose.match(/export const GHOST_CONTAINER_PORT = (\d+);/)?.[1];

test('the image probe sends the header render-core sends', () => {
  assert.ok(composeHeader, 'render-core names the forwarded-proto header');
  assert.match(imageProbe, /--header '([^']+)'/);
  assert.equal(imageProbe.match(/--header '([^']+)'/)[1], composeHeader);
});

test('the image probe reaches the same loopback port render-core does', () => {
  assert.ok(composePort, 'render-core names the Ghost container port');
  assert.match(imageProbe, new RegExp(`http://127\\.0\\.0\\.1:\\$\\{PORT:-${composePort}\\}/`));
});
