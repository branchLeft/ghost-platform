// The real gates' wiring, with no Docker: a recorder stands in for the command
// runner. Each gate must run the check it stands for, against the image it was
// given, and be red when that check exits non-zero.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REQUIRED_GATES } from './gate-set.mjs';
import { realGates } from './gates.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const IMAGE = 'ghost-platform:ci';
const DIGEST = `sha256:${'c'.repeat(64)}`;

// A recorder: calls are kept, and `fail` names the argv fragments that exit 1.
function recorder({ fail = [] } = {}) {
  const calls = [];
  const exec = async (argv, options = {}) => {
    calls.push({ argv, ...options });
    const line = argv.join(' ');
    return fail.some((f) => line.includes(f))
      ? { code: 1, output: `${line.split(' ').at(-1)} failed` }
      : { code: 0, output: '' };
  };
  return { calls, exec };
}

const gateNamed = (gates, name) => gates.find((gate) => gate.name === name);

test('the real gates are exactly the required set, none missing and none extra', () => {
  const gates = realGates({ repoRoot: ROOT, exec: recorder().exec });
  assert.deepEqual(
    gates.map((gate) => gate.name),
    REQUIRED_GATES
  );
});

// The check each gate stands for: a fragment its command line must carry.
const COMMANDS = {
  'core-untouched': 'scripts/assert_ghost_core_untouched.py',
  smoke: 'scripts/smoke-test.sh',
  storage: 'scripts/test-storage-guard.sh',
  'theme-scan': 'themes/image/themes.image.test.mjs',
  mail: 'scripts/mail-gate/mail-gate.mjs',
  'content-policy': 'csp/gate/csp-regression-gate.sh',
  'node-env': 'gate-set/node_env_gate.py',
};

for (const [name, fragment] of Object.entries(COMMANDS)) {
  test(`${name}: runs ${fragment} on the candidate image and is green when it exits 0`, async () => {
    const { calls, exec } = recorder();
    const outcome = await gateNamed(realGates({ repoRoot: ROOT, exec }), name).run({
      image: IMAGE,
      digest: DIGEST,
    });
    assert.equal(outcome.ok, true);
    const call = calls.find((c) => c.argv.join(' ').includes(fragment));
    assert.ok(call, `a command carries ${fragment}`);
    const carriesImage = call.argv.includes(IMAGE) || call.env?.IMAGE === IMAGE;
    assert.ok(carriesImage, 'the candidate image is handed to the check');
  });

  test(`${name}: is red when ${fragment} exits non-zero, with its output kept`, async () => {
    const { exec } = recorder({ fail: [fragment] });
    const outcome = await gateNamed(realGates({ repoRoot: ROOT, exec }), name).run({
      image: IMAGE,
      digest: DIGEST,
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.detail, /failed/);
  });
}

test('core-untouched: reads the base from the Dockerfile and runs the script with -I', async () => {
  const { calls, exec } = recorder();
  await gateNamed(realGates({ repoRoot: ROOT, exec }), 'core-untouched').run({
    image: IMAGE,
    digest: DIGEST,
  });
  assert.deepEqual(calls[0].argv.slice(0, 3), [
    'python3',
    '-I',
    path.join(ROOT, 'scripts', 'assert_ghost_core_untouched.py'),
  ]);
  const flag = calls[0].argv.indexOf('--base-from-dockerfile');
  assert.equal(calls[0].argv[flag + 1], path.join(ROOT, 'Dockerfile'));
  assert.equal(calls[0].argv.at(-1), IMAGE);
});

test('core-untouched: red carries the script output as the detail', async () => {
  const exec = async () => ({
    code: 1,
    output: 'changed in core: server/models/settings.js\n1 problem(s)',
  });
  const outcome = await gateNamed(realGates({ repoRoot: ROOT, exec }), 'core-untouched').run({
    image: IMAGE,
    digest: DIGEST,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /changed in core: server\/models\/settings\.js/);
});

test('core-untouched: a script that cannot start (127) is red, never a pass', async () => {
  const exec = async () => ({ code: 127, output: 'spawn python3 ENOENT' });
  const outcome = await gateNamed(realGates({ repoRoot: ROOT, exec }), 'core-untouched').run({
    image: IMAGE,
    digest: DIGEST,
  });
  assert.equal(outcome.ok, false);
});

test('storage: the image tests run in the scanning-storage directory with IMAGE set', async () => {
  const { calls, exec } = recorder();
  await gateNamed(realGates({ repoRoot: ROOT, exec }), 'storage').run({
    image: IMAGE,
    digest: DIGEST,
  });
  const imageTests = calls.find((c) => c.argv.join(' ').includes('test/image/*.image.test.mjs'));
  assert.equal(imageTests.cwd, path.join(ROOT, 'adapters', 'scanning-storage'));
  assert.equal(imageTests.env.IMAGE, IMAGE);
});

test('storage: both checks are needed, and either one failing is red', async () => {
  for (const fragment of ['scripts/test-storage-guard.sh', 'test/image/*.image.test.mjs']) {
    const { exec } = recorder({ fail: [fragment] });
    const outcome = await gateNamed(realGates({ repoRoot: ROOT, exec }), 'storage').run({
      image: IMAGE,
      digest: DIGEST,
    });
    assert.equal(outcome.ok, false, fragment);
  }
});

test('the image files the checks read exist in the repository', () => {
  for (const fragment of [...Object.values(COMMANDS), 'Dockerfile']) {
    assert.ok(fs.existsSync(path.join(ROOT, fragment)), fragment);
  }
  const dir = path.join(ROOT, 'adapters', 'scanning-storage', 'test', 'image');
  assert.ok(fs.readdirSync(dir).some((file) => file.endsWith('.image.test.mjs')));
});

// The node-env verdict is Python, so its unit tests run here, in the node suite
// CI already runs. A judge() that returns true for any value fails them.
test('node-env: the Python verdict tests pass (judge is exact; usage errors exit 2)', () => {
  const run = spawnSync('python3', ['-m', 'unittest', 'test_node_env_gate.py'], {
    cwd: path.join(ROOT, 'gate-set'),
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});
