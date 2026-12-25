// The seven real gates. Each is one existing check run against the candidate
// image; this file adds no verdict logic of its own. A gate passes only when
// every command it runs exits 0. Which command stands behind which gate, and
// what is not covered: gate-set/README.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TAIL_BYTES = 4000;

/**
 * Runs argv with no shell, streams its output to this process, and resolves
 * with the exit code and the last bytes of what it printed. A command that
 * cannot start resolves with code 127.
 */
export function spawnExec(argv, { cwd, env = {} } = {}) {
  return new Promise((resolve) => {
    let tail = '';
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const keep = (chunk) => {
      process.stdout.write(chunk);
      tail = (tail + chunk.toString('utf8')).slice(-TAIL_BYTES);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (error) => resolve({ code: 127, output: String(error.message) }));
    child.on('close', (code) => resolve({ code: code ?? 1, output: tail }));
  });
}

const commandsOk = (runs) => runs.every((run) => run.code === 0);
const tailOf = (runs) => runs.map((run) => run.output).join('\n');

/**
 * The seven gates, in the order REQUIRED_GATES names them. `exec` is the
 * command runner (default: a real process); tests pass a recorder.
 */
export function realGates({ repoRoot, exec = spawnExec, readFile = fs.readFileSync }) {
  const at = (...parts) => path.join(repoRoot, ...parts);
  const imageEnv = (image) => ({ IMAGE: image });

  return [
    {
      name: 'core-untouched',
      async run({ image }) {
        const coreRun = await exec(
          [
            'python3',
            '-I',
            at('scripts', 'assert_ghost_core_untouched.py'),
            '--base-from-dockerfile',
            at('Dockerfile'),
            '--image',
            image,
          ],
          { cwd: repoRoot }
        );
        return { ok: coreRun.code === 0, detail: coreRun.code === 0 ? '' : coreRun.output };
      },
    },
    {
      name: 'smoke',
      async run({ image }) {
        const smokeRun = await exec(['sh', at('scripts', 'smoke-test.sh'), image], {
          cwd: repoRoot,
        });
        return { ok: smokeRun.code === 0, detail: smokeRun.code === 0 ? '' : smokeRun.output };
      },
    },
    {
      name: 'storage',
      async run({ image }) {
        const guardRun = await exec(['sh', at('scripts', 'test-storage-guard.sh'), image], {
          cwd: repoRoot,
        });
        const storageRun = await exec(['node', '--test', 'test/image/*.image.test.mjs'], {
          cwd: at('adapters', 'scanning-storage'),
          env: imageEnv(image),
        });
        const storageRuns = [guardRun, storageRun];
        return {
          ok: storageRun.code === 0 && guardRun.code === 0,
          detail: commandsOk(storageRuns) ? '' : tailOf(storageRuns),
        };
      },
    },
    {
      name: 'theme-scan',
      async run({ image }) {
        const themeRun = await exec(['node', '--test', 'themes/image/themes.image.test.mjs'], {
          cwd: repoRoot,
          env: imageEnv(image),
        });
        return { ok: themeRun.code === 0, detail: themeRun.code === 0 ? '' : themeRun.output };
      },
    },
    {
      name: 'mail',
      async run({ image }) {
        const mailRun = await exec(['node', at('scripts', 'mail-gate', 'mail-gate.mjs'), image], {
          cwd: repoRoot,
        });
        return { ok: mailRun.code === 0, detail: mailRun.code === 0 ? '' : mailRun.output };
      },
    },
    {
      name: 'content-policy',
      async run({ image }) {
        const policyRun = await exec(['sh', at('csp', 'gate', 'csp-regression-gate.sh'), image], {
          cwd: repoRoot,
        });
        return { ok: policyRun.code === 0, detail: policyRun.code === 0 ? '' : policyRun.output };
      },
    },
    {
      name: 'node-env',
      async run({ image }) {
        const envRun = await exec(['python3', at('gate-set', 'node_env_gate.py'), image], {
          cwd: repoRoot,
        });
        return { ok: envRun.code === 0, detail: envRun.code === 0 ? '' : envRun.output };
      },
    },
  ];
}
