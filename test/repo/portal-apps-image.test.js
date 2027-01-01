import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// The portal-apps image is what a deployment pins, so its inputs are controls:
// the base image is digest-pinned to the one the image scan judged, the build
// tool is an exact version, npm is gone from the final image, and the pnpm
// store never reaches it.
const DOCKERFILE = path.join(import.meta.dirname, '..', '..', 'portal', 'Dockerfile');

// The base the image scan judges on the candidate change: node:26.15.1-alpine3.24, multi-architecture index.
const SCANNED_BASE =
  'node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f';
const PNPM = 'pnpm@11.28.11';

// Whole-line comments and trailing ones (a `#` after whitespace) both go, so
// text inside a comment can never satisfy a check.
const withoutComments = (text) => text.replace(/^\s*#.*$/gm, '').replace(/\s+#.*$/gm, '');

const dockerfile = withoutComments(fs.readFileSync(DOCKERFILE, 'utf8'));

test('the base image is one FROM line, pinned by digest to the scanned digest', () => {
  const froms = dockerfile.split('\n').filter((line) => /^\s*FROM\s/.test(line));
  assert.deepEqual(froms, [`FROM ${SCANNED_BASE}`]);
});

test('the base image is never a bare tag', () => {
  assert.doesNotMatch(dockerfile, /^FROM\s+[^\s@]+\s*$/m);
});

test('the global pnpm is an exact version, and nothing else is installed globally', () => {
  const global = /^\s*sh -eu -c 'npm install --global (.+?);/m.exec(dockerfile);
  assert.ok(global, 'the install RUN installs pnpm globally');
  assert.deepEqual(global[1].trim().split(/\s+/), [PNPM]);
});

test('the pnpm version matches the packageManager pin of the packages it builds', () => {
  for (const dir of [
    'portal/apps',
    'portal/data',
    'services/identity',
    'services/request-guard',
    'services/broker',
  ]) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', '..', dir, 'package.json'), 'utf8')
    );
    assert.equal(pkg.packageManager, PNPM, `${dir} packageManager`);
  }
});

test('npm is removed in the same RUN that installs with it', () => {
  const runs = dockerfile.split(/^RUN\s/m).slice(1);
  const installRun = runs.find((run) => run.includes('npm install --global'));
  assert.ok(installRun, 'a RUN installs with npm');
  assert.match(installRun, /rm -rf \/usr\/local\/lib\/node_modules\/npm\b/);
  assert.ok(
    installRun.indexOf('npm install --global') <
      installRun.indexOf('rm -rf /usr/local/lib/node_modules/npm')
  );
});

test('the pnpm store is removed in the same RUN that installs into it', () => {
  const runs = dockerfile.split(/^RUN\s/m).slice(1);
  const installRun = runs.find((run) => run.includes('pnpm install'));
  assert.ok(installRun, 'a RUN installs with pnpm');
  assert.match(installRun, /pnpm store path/);
  assert.match(installRun, /rm -rf "\$store"/);
  assert.ok(installRun.indexOf('pnpm install') < installRun.indexOf('rm -rf "$store"'));
});

test('zlib, libcrypto3, libssl3 and busybox are upgraded before anything else runs', () => {
  const upgrade = dockerfile.match(/^RUN apk upgrade --no-cache(.*)$/m);
  const upgraded = upgrade ? upgrade[1].trim().split(/\s+/) : [];
  const required = ['zlib', 'libcrypto3', 'libssl3', 'busybox', 'busybox-binsh', 'ssl_client'];
  assert.deepEqual(
    required.filter((pkg) => !upgraded.includes(pkg)),
    [],
    'CVE-2026-4738, the 3.5.9-r1 fixes and CVE-2026-140044'
  );
});

test('ssh-keygen is the one pinned Alpine package the approval signature needs (workspace#5359)', () => {
  // Alpine 3.24's openssh-keygen, read from the pinned base with `apk policy`; exact, as zlib is in demo-edge.
  assert.match(dockerfile, /^RUN apk add --no-cache openssh-keygen=10\.3_p1-r2$/m);
});

test('pnpm is removed from the final image in the same RUN that installs it', () => {
  const runs = dockerfile.split(/^RUN\s/m).slice(1);
  const installRun = runs.find((run) => run.includes('npm install --global'));
  assert.ok(installRun, 'a RUN installs with npm');
  assert.match(installRun, /rm -rf \/usr\/local\/lib\/node_modules\/pnpm\b/);
  assert.ok(
    installRun.indexOf('npm install --global') <
      installRun.indexOf('rm -rf /usr/local/lib/node_modules/pnpm')
  );
});

test('the final stage runs as a numeric non-root uid and has a health check (CON-4, CON-14)', () => {
  const user = [...dockerfile.matchAll(/^USER\s+(\S+)$/gm)].pop();
  assert.ok(user && /^[1-9]\d*(:\d+)?$/.test(user[1]), 'the last USER is a numeric non-root uid');
  assert.match(dockerfile, /^HEALTHCHECK\s/m);
});

test('the broker package is copied, built before the applications, and pruned like the others', () => {
  assert.match(dockerfile, /^COPY services\/broker\/ services\/broker\/$/m);
  const runs = dockerfile.split(/^RUN\s/m).slice(1);
  const installRun = runs.find((run) => run.includes('pnpm install'));
  assert.ok(installRun, 'a RUN installs with pnpm');
  const loops = [...installRun.matchAll(/for dir in ([^;]+); do/g)].map((m) =>
    m[1].trim().split(/\s+/)
  );
  assert.equal(loops.length, 2, 'one loop builds and one prunes');
  const [built, pruned] = loops;
  assert.ok(built.includes('services/broker'), 'the broker is built');
  assert.ok(
    built.indexOf('services/broker') < built.indexOf('portal/apps'),
    'the broker is built before the applications that import its output'
  );
  assert.ok(pruned.includes('services/broker'), 'the broker is pruned to production dependencies');
  assert.deepEqual([...built].sort(), [...pruned].sort(), 'what is built is what is pruned');
});

test('the build context leaves out the broker files the image never uses', () => {
  const ignore = fs.readFileSync(
    path.join(import.meta.dirname, '..', '..', 'portal', 'Dockerfile.dockerignore'),
    'utf8'
  );
  const lines = ignore.split('\n').map((line) => line.trim());
  for (const entry of [
    'services/broker/release',
    'services/broker/systemd',
    'services/broker/contract',
  ]) {
    assert.ok(lines.includes(entry), `${entry} is not in the build context`);
  }
  // The source the image builds from stays in.
  assert.ok(!lines.includes('services/broker/src') && !lines.includes('services/broker'));
});
