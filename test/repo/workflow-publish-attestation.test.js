// Every workflow that publishes an @branchleft package signs the tarball it
// publishes. These checks pin what a mistake would silently undo: the shared
// attest action is called, pinned to the reviewed commit, in the same job that
// packs and publishes, between the pack and the publish; the publish takes the
// packed file and nothing else; the identity is a literal equal to this file's
// own path; and the two signing grants sit on that one job and nowhere else.
// What the action checks is in branchLeft/github-workflows, with its own tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { jobBlock } from '../test-support/workflow-text.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPO = 'branchLeft/ghost-platform';
const ACTION = 'branchLeft/github-workflows/.github/actions/attest-npm-tarball';
const ACTION_SHA = '2a3dec60864abc9e30bf5099b3554713aa6027b2';
const ACTION_LINE = `${ACTION}@${ACTION_SHA} # v1.7.0`;
const SIGNING = ['id-token: write', 'attestations: write'];

const uncommented = (file) =>
  fs.readFileSync(path.join(ROOT, file), 'utf-8').replace(/^[ \t]*#.*$/gm, '');

// The steps of a job as { name, text }, in order.
function steps(job) {
  return job
    .split(/^ {6}- (?=name: )/m)
    .slice(1)
    .map((text) => ({ name: text.match(/^name: (.*)$/m)[1], text }));
}

// The lines of a job's own `permissions:` block (job level, six-space grants).
function permissions(job) {
  const block = job.match(/^ {4}permissions:\n((?: {6}\S.*\n)+)/m);
  assert.ok(block, 'job has a permissions block');
  return block[1]
    .split('\n')
    .filter(Boolean)
    .map((line) => line.trim());
}

const WORKFLOWS = [
  {
    file: 'publish-render-core.yml',
    job: 'publish',
    ref: 'refs/tags/render-core-v${version}',
    publish: /^ {8}run: pnpm publish "\$\{TARBALL\}" --no-git-checks$/m,
    guarded: false,
  },
  {
    file: 'publish-ring-controller.yml',
    job: 'publish',
    ref: 'refs/tags/ring-controller-v${version}',
    publish: /^ {8}run: pnpm publish "\$\{TARBALL\}" --no-git-checks$/m,
    guarded: false,
  },
  {
    file: 'publish-tenant-package.yml',
    job: 'publish',
    ref: 'refs/tags/v${version}',
    publish: /^ {8}run: pnpm publish "\$\{TARBALL\}" --no-git-checks$/m,
    guarded: false,
  },
];

for (const { file, job: jobName, ref, publish, guarded } of WORKFLOWS) {
  const text = uncommented(`.github/workflows/${file}`);
  const job = jobBlock(text, jobName);
  const list = steps(job);
  const at = (needle) => list.findIndex((s) => s.name.startsWith(needle));
  const attest = list[at('Attest the tarball')];

  test(`${file}: the shared attest action is called once, pinned to the reviewed commit`, () => {
    assert.ok(attest, 'the job has an attest step');
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (\S.*)$/gm)]
      .map((m) => m[1])
      .filter((u) => u.startsWith(ACTION));
    assert.deepEqual(uses, [ACTION_LINE]);
    assert.ok(attest.text.includes(`uses: ${ACTION_LINE}`), 'it is called in the publish job');
  });

  test(`${file}: the attest sits after the pack and before the publish`, () => {
    const pack = at('Pack');
    const publishAt = at('Publish');
    assert.ok(pack > -1 && publishAt > -1, 'the job packs and publishes');
    assert.ok(pack < at('Attest the tarball') && at('Attest the tarball') < publishAt);
  });

  test(`${file}: the publish takes the packed file, not the source directory`, () => {
    const step = list[at('Publish')];
    assert.match(step.text, publish);
    assert.match(step.text, /TARBALL: \$\{\{ steps\.pack\.outputs\.tarball \}\}/);
    assert.match(attest.text, /tarball: \$\{\{ steps\.pack\.outputs\.tarball \}\}/);
    assert.doesNotMatch(
      text,
      /(?:pnpm|npm) publish(?! "\$\{TARBALL\}")/,
      'no publish of a directory'
    );
  });

  test(`${file}: the identity is literal, equal to this file, never read from the run`, () => {
    assert.deepEqual(
      [...attest.text.matchAll(/^\s*signer-workflow: (\S+)\s*$/gm)].map((m) => m[1]),
      [`${REPO}/.github/workflows/${file}`]
    );
    assert.deepEqual(
      [...attest.text.matchAll(/^\s*repo: (\S+)\s*$/gm)].map((m) => m[1]),
      [REPO]
    );
    assert.doesNotMatch(attest.text, /workflow_ref|job_workflow_ref|github\./);
    if (guarded) {
      assert.match(attest.text, /^ {10}ref: refs\/heads\/main$/m);
    } else {
      assert.match(attest.text, /^ {10}ref: \$\{\{ steps\.pack\.outputs\.ref \}\}$/m);
      const packText = list[at('Pack')].text;
      assert.ok(
        packText.includes(`"ref=${ref}"`),
        `the ref is built from the packed version: ${ref}`
      );
    }
  });

  test(`${file}: the job holds exactly its two signing grants beside its own`, () => {
    const grants = permissions(job);
    for (const grant of SIGNING) assert.ok(grants.includes(grant), `${grant} is on the job`);
    assert.deepEqual(
      grants.filter((g) => !SIGNING.includes(g)),
      ['contents: read', 'packages: write']
    );
  });

  test(`${file}: the signing grants are on no other job and not on the workflow`, () => {
    assert.equal(text.match(/id-token:/g).length, 1, 'id-token appears once');
    assert.equal(text.match(/attestations:/g).length, 1, 'attestations appears once');
    const before = text.slice(0, text.indexOf('\njobs:'));
    assert.doesNotMatch(before, /id-token|attestations/);
  });

  test(`${file}: the credentials are the run's own token, unchanged`, () => {
    const names = [...text.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    assert.ok(
      names.every((n) => n === 'GITHUB_TOKEN'),
      `unexpected secret: ${names}`
    );
  });
}

// speckify.yml publishes through Speckify's own composite action at a pinned
// commit: `build` for the drift guard, then `publish`, which packs, attests and
// publishes the same tarballs. The generic checks above do not describe it.
const SPECKIFY_FILE = 'speckify.yml';
const SPECKIFY_SHA = 'b9be3996ac8684f44bc6ff53dbc4d5cc787816bd';
const SPECKIFY_LINE = `branchLeft/speckify@${SPECKIFY_SHA} # v0.1.2`;
const speckifyText = uncommented(`.github/workflows/${SPECKIFY_FILE}`);
const speckifyPublish = jobBlock(speckifyText, 'publish');
const speckifySteps = steps(speckifyPublish);
const speckifyStep = (name) => speckifySteps.find((s) => s.name.startsWith(name));
const speckifyWith = (step) =>
  Object.fromEntries(
    [...step.text.matchAll(/^ {10}([a-z-]+): (.*)$/gm)].map((m) => [
      m[1],
      m[2].replace(/^'|'$/g, ''),
    ])
  );

test('speckify.yml: Speckify is used only at the reviewed commit, and nothing publishes directly', () => {
  const uses = [...speckifyText.matchAll(/^\s*(?:- )?uses: (\S.*)$/gm)]
    .map((m) => m[1])
    .filter((u) => u.startsWith('branchLeft/speckify@'));
  assert.deepEqual(uses, [SPECKIFY_LINE, SPECKIFY_LINE], 'build and publish, both at the commit');
  assert.doesNotMatch(speckifyText, /(?:pnpm|npm) publish/, 'no direct publish command');
});

test('speckify.yml: the publish job builds, then runs speckify publish with attestation on', () => {
  const build = speckifyStep('Generate the packages');
  const publish = speckifyStep('speckify publish');
  assert.ok(build && publish, 'the job has the build and the publish steps');
  assert.deepEqual(speckifyWith(build).command, 'build');
  assert.deepEqual(speckifyWith(publish).command, 'publish');
  assert.deepEqual(speckifyWith(publish).attest, 'true');
  assert.ok(speckifySteps.indexOf(build) < speckifySteps.indexOf(publish), 'build before publish');
});

test('speckify.yml: the attestation identity is literal, equal to this file, never read from the run', () => {
  const w = speckifyWith(speckifyStep('speckify publish'));
  assert.equal(w['attestation-repo'], REPO);
  assert.equal(w['attestation-signer-workflow'], `${REPO}/.github/workflows/${SPECKIFY_FILE}`);
  assert.equal(w['attestation-source-ref'], 'refs/heads/main');
  assert.doesNotMatch(speckifyPublish, /workflow_ref|job_workflow_ref|github\.(?:workflow|job)/);
});

test('speckify.yml: the publish job runs only on a push to main, with no step-level skip', () => {
  const condition = speckifyPublish.match(/^ {4}if: (.*)$/m)?.[1];
  assert.equal(condition, "github.event_name != 'pull_request' && github.ref == 'refs/heads/main'");
  assert.doesNotMatch(speckifyPublish, /^ {6}if: /m, 'no step-level if that could skip publishing');
});

test('speckify.yml: the signing grants sit on the publish job, once, and nowhere else', () => {
  const grants = permissions(speckifyPublish);
  for (const grant of SIGNING) assert.ok(grants.includes(grant), `${grant} is on the job`);
  assert.deepEqual(
    grants.filter((g) => !SIGNING.includes(g)),
    ['contents: read', 'packages: write']
  );
  assert.equal(speckifyText.match(/id-token:/g).length, 1, 'id-token appears once');
  assert.equal(speckifyText.match(/attestations:/g).length, 1, 'attestations appears once');
});

test('speckify.yml: the only secret used is the run token', () => {
  const names = [...speckifyText.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
  assert.ok(
    names.every((n) => n === 'GITHUB_TOKEN'),
    `unexpected secret: ${names}`
  );
});

test('speckify check job is not given the signing grants', () => {
  const check = jobBlock(uncommented('.github/workflows/speckify.yml'), 'check');
  for (const grant of SIGNING) assert.ok(!permissions(check).includes(grant));
});
