// The broker release workflow signs and publishes code that later runs as a
// root-adjacent service, so a mistake in it is silent: a release that
// verifies as genuine and is not. These checks pin the properties that keep
// it safe -- the tag prefix that keeps it apart from the other two release
// workflows, the split of privileges between the job that runs dependency
// code and the job that signs, the order of the tag check, the attestation
// and the release, what exactly is attested, and that every action is pinned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { globToRegex, tagPatterns, uncommented } from '../test-support/workflow-text.ts';

const WORKFLOWS = path.join(import.meta.dirname, '..', '..', '.github', 'workflows');

// The text of one job: from its `  name:` line to the next job or the end.
function jobBlock(text, name) {
  const start = text.search(new RegExp(`^  ${name}:\\n`, 'm'));
  assert.ok(start > -1, `workflow has a ${name} job`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^  [a-z][\w-]*:\n/m);
  return next === -1 ? text.slice(start) : text.slice(start, start + 1 + next);
}

const release = uncommented('broker-release.yml');
const renderCore = uncommented('publish-render-core.yml');
const tenant = uncommented('publish-tenant-package.yml');
const beforeJobs = release.slice(0, release.indexOf('\njobs:'));
const build = jobBlock(release, 'build');
const publish = jobBlock(release, 'release');

test('triggers on a broker release tag and on pull requests, never on dispatch', () => {
  assert.deepEqual(tagPatterns(release), ['broker-v[0-9]+.[0-9]+.[0-9]+']);
  assert.match(release, /^ {2}pull_request:/m);
  assert.doesNotMatch(release, /workflow_dispatch/, 'a dispatch could sign an arbitrary ref');
});

test("none of the three release tag patterns matches another's tags", () => {
  const broker = globToRegex(tagPatterns(release)[0]);
  const render = globToRegex(tagPatterns(renderCore)[0]);
  const tenantRe = globToRegex(tagPatterns(tenant)[0]);
  assert.ok(broker.test('broker-v1.2.3'));
  assert.ok(render.test('render-core-v1.2.3'));
  assert.ok(tenantRe.test('v1.2.3'));
  for (const tag of ['v1.2.3', 'render-core-v1.2.3', 'xbroker-v1.2.3', 'broker-v1.2']) {
    assert.ok(!broker.test(tag), `${tag} must not start the broker release`);
  }
  assert.ok(!render.test('broker-v1.2.3'), 'a broker tag must not start the render-core release');
  assert.ok(!tenantRe.test('broker-v1.2.3'), 'a broker tag must not start the tenant release');
});

test('top-level permissions are read-only', () => {
  assert.match(beforeJobs, /permissions:\n {2}contents: read\n {2}packages: read\n/);
  assert.doesNotMatch(beforeJobs, /write|id-token|attestations/);
});

test('the write and signing permissions appear only in the release job', () => {
  for (const grant of ['id-token: write', 'attestations: write', 'contents: write']) {
    assert.equal(release.split(grant).length - 1, 1, `${grant} appears exactly once`);
    assert.ok(publish.includes(grant), `${grant} is in the release job`);
    assert.ok(!build.includes(grant), `${grant} is not in the build job`);
  }
  assert.ok(!/permissions:/.test(build), 'the build job takes only the read-only top level');
  assert.match(publish, /if: github\.ref_type == 'tag'/);
  assert.match(publish, /needs: build/);
});

test('the only secret referenced is the run token', () => {
  const secrets = [...release.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secrets.length > 0);
  assert.ok(
    secrets.every((name) => name === 'GITHUB_TOKEN'),
    `unexpected secret: ${secrets}`
  );
});

test('the release job runs no install or build step', () => {
  assert.doesNotMatch(
    publish,
    /pnpm|npm |npx|yarn|setup-node|action-setup|working-directory: (services|render-core)/
  );
  // And the build job is where dependency code runs.
  assert.match(build, /pnpm install --frozen-lockfile/);
  assert.match(build, /pnpm run bundle/);
});

test('the tag is checked before it is attested, and attested before it is released', () => {
  const check = publish.indexOf('check_release_tag.py');
  const digest = publish.indexOf('sha256sum --check');
  const attest = publish.indexOf('actions/attest-build-provenance@');
  const create = publish.indexOf('gh release create');
  assert.ok(check > -1 && digest > -1 && attest > -1 && create > -1);
  assert.ok(check < attest, 'the tag check runs before the attestation');
  assert.ok(digest < attest, 'the digest check runs before the attestation');
  assert.ok(attest < create, 'the attestation runs before the release is created');
});

test('the tag check is given everything it refuses on', () => {
  for (const flag of [
    '--tag',
    '--ref-json',
    '--tag-json',
    '--package-json',
    '--expect-sha "${GITHUB_SHA}"',
    '--repo-dir',
  ]) {
    assert.ok(publish.includes(flag), `check_release_tag.py is given ${flag}`);
  }
});

test('the attested subject is exactly the tarball', () => {
  const subjects = [...publish.matchAll(/subject-[a-z]+: (.*)/g)];
  assert.equal(subjects.length, 1);
  assert.equal(subjects[0][0].split(':')[0], 'subject-path');
  assert.equal(
    subjects[0][1].trim(),
    'broker-release/broker-bundle-${{ needs.build.outputs.version }}.tar.gz'
  );
  assert.doesNotMatch(subjects[0][1], /\*/, 'no glob in the subject');
});

test('the release carries the tarball, its digest and its attestation, and never replaces one', () => {
  for (const asset of [
    'broker-bundle-${BUILD_VERSION}.tar.gz"',
    'broker-bundle-${BUILD_VERSION}.tar.gz.sha256"',
    'broker-bundle-${BUILD_VERSION}.tar.gz.sigstore.json"',
  ]) {
    assert.ok(publish.includes(asset), `release asset ${asset}`);
  }
  assert.doesNotMatch(publish, /gh release (edit|upload|delete)|--clobber/);
});

test('every action is pinned to a full commit sha with a version comment', () => {
  // The one local composite that pins pnpm and setup-node once is the only unpinned `uses`.
  const uses = [...release.matchAll(/^\s*(?:- )?uses: (\S.*)$/gm)]
    .map((m) => m[1])
    .filter((line) => line !== './.github/actions/setup-pnpm-node');
  assert.ok(uses.length >= 5);
  for (const line of uses) {
    assert.match(line, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `pinned: ${line}`);
  }
  assert.ok(uses.some((line) => line.startsWith('actions/attest-build-provenance@')));
});

test('every job sets a timeout', () => {
  for (const job of [build, publish]) {
    assert.match(job, /timeout-minutes: \d+/);
  }
});

// --- the pnpm cache is off on a tag run -------------------------------------

// In an Actions expression '' is falsy, so `ref_type == 'tag' && '' || 'pnpm'`
// is 'pnpm' on a tag too. This small evaluator follows the documented rules:
// `&&` and `||` return an operand, not a boolean, and '' / 0 / false / null are
// falsy. It handles only what the cache line uses: ==, !=, string literals and
// the one context value.
function evaluateExpression(expression, context) {
  const falsy = (value) => value === '' || value === false || value === 0 || value === null;
  const atom = (text) => {
    const t = text.trim();
    const compare = t.match(/^github\.ref_type\s*(==|!=)\s*'([^']*)'$/);
    if (compare) {
      return compare[1] === '=='
        ? context.ref_type === compare[2]
        : context.ref_type !== compare[2];
    }
    const literal = t.match(/^'([^']*)'$/);
    assert.ok(literal, `unsupported expression term: ${t}`);
    return literal[1];
  };
  const andChain = (text) => {
    const operands = text.split('&&').map(atom);
    return operands.find(falsy) ?? operands[operands.length - 1];
  };
  const operands = expression.split('||').map(andChain);
  return operands.find((value) => !falsy(value)) ?? operands[operands.length - 1];
}

test('the build job gives a tag run no pnpm cache and every other run the cache', () => {
  const lines = build.split('\n').filter((line) => /^\s*cache:/.test(line));
  assert.equal(lines.length, 1, 'one cache line in the build job');
  assert.equal(
    lines[0].trim(),
    "cache: ${{ github.ref_type != 'tag' && 'pnpm' || '' }}",
    'the exact form: the cache name sits right of the && and an empty string right of the ||'
  );
  assert.doesNotMatch(
    build,
    /ref_type == 'tag' && '' \|\| 'pnpm'/,
    'the inverted form gives a tag run the cache'
  );
  assert.doesNotMatch(build, /cache: pnpm/, 'no unconditional cache');

  const expression = lines[0].match(/\$\{\{\s*(.*?)\s*\}\}/)[1];
  assert.equal(
    evaluateExpression(expression, { ref_type: 'tag' }),
    '',
    'a tag run: empty, so no cache'
  );
  assert.equal(
    evaluateExpression(expression, { ref_type: 'branch' }),
    'pnpm',
    'a branch run keeps the cache'
  );

  // The evaluator must tell the two forms apart, or the checks above prove nothing.
  const inverted = "github.ref_type == 'tag' && '' || 'pnpm'";
  assert.equal(
    evaluateExpression(inverted, { ref_type: 'tag' }),
    'pnpm',
    'the inverted form caches on a tag'
  );
});

// --- what the attestation is said to prove ----------------------------------

const releaseRaw = fs.readFileSync(path.join(WORKFLOWS, 'broker-release.yml'), 'utf-8');
const flatten = (text) => text.replace(/^[ \t]*#[ \t]?/gm, '').replace(/\s+/g, ' ');

test('the attestation is described as showing the run and the tag commit, not a clean build', () => {
  const header = flatten(releaseRaw.slice(0, releaseRaw.indexOf('\non:')));
  assert.match(
    header,
    /commit the tag named when the run started/,
    'the workflow header: which commit'
  );
  assert.match(header, /which workflow run produced the bytes/, 'the workflow header: which run');
  assert.match(
    header,
    /does not show the bytes are a clean build/,
    'the workflow header: the limit'
  );
  assert.doesNotMatch(
    header,
    /this workflow, at this tag, from this commit/,
    'the header no longer says the bytes were built from the tag commit'
  );
});

test('the workflow says next to --expect-sha that GITHUB_SHA on an annotated tag is unexercised', () => {
  const lines = releaseRaw.split('\n');
  const python = lines.findIndex((line) => line.includes('python3 -I services/broker/release/'));
  assert.ok(python > -1, 'the tag check invocation');
  assert.ok(
    lines.slice(python, python + 8).some((line) => line.includes('--expect-sha "${GITHUB_SHA}"')),
    '--expect-sha "${GITHUB_SHA}" is part of that invocation'
  );
  const comment = [];
  for (let i = python - 1; i >= 0 && /^\s*#/.test(lines[i]); i--) comment.unshift(lines[i]);
  const text = flatten(comment.join('\n'));
  assert.match(text, /unexercised/i);
  assert.match(text, /GITHUB_SHA/);
  assert.match(text, /annotated-tag push/);
  assert.match(text, /commit and not the tag object/);
  assert.match(text, /fails closed/);
  assert.match(text, /first live tag/);
});
