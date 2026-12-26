import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRig, type Rig } from '../support/serviceHarness.js';

// The provisioning controller as its own process: the built entry point, started with the same
// environment a deployment gives it, answering over HTTP. This is the first leg of the one CI run
// (workspace#6112); the in-process tests elsewhere in this package never start the real entry.

const ENTRY = fileURLToPath(new URL('../../dist/src/service/main.js', import.meta.url));

// Spelled out instead of NodeJS.ProcessEnv, so this file needs no ambient Node types for lint.
type ProcessEnv = Record<string, string | undefined>;

let rig: Rig | undefined;
let child: ChildProcess | undefined;

function environment(files: Rig['files'], stateDir: string): ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '',
    PORT: '0',
    LISTEN_HOST: '127.0.0.1',
    PROVISIONING_OWNER_CREDENTIAL_FILE: files.owner,
    PROVISIONING_TENANT_KEY_FILE: files.tenantKey,
    PROVISIONING_DEMOS_FILE: files.demos,
    PROVISIONING_STATE_DIR: stateDir,
  };
}

/** Starts the entry and resolves with its base URL once it prints the listening line. */
function start(env: ProcessEnv): Promise<{ baseUrl: string; output: () => string }> {
  child = spawn(process.execPath, [ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (err += chunk.toString()));
  return new Promise((resolve, reject) => {
    // 'close' comes after the output streams end, so the refusal text is complete when read.
    child?.on('close', (code) => {
      clearInterval(timer);
      reject(new Error(`exited with ${String(code)} before listening: ${err}`));
    });
    const timer = setInterval(() => {
      const match = /listening on (\S+):(\d+)/.exec(out);
      if (match) {
        clearInterval(timer);
        resolve({
          baseUrl: `http://${match[1] ?? '127.0.0.1'}:${match[2] ?? '0'}`,
          output: () => out + err,
        });
      }
    }, 50);
  });
}

afterEach(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child?.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  }
  child = undefined;
  await rig?.cleanup();
  rig = undefined;
});

describe('the provisioning controller as a process', () => {
  it('starts from its built entry with the deployment environment and answers /healthz', async () => {
    expect(existsSync(ENTRY), 'run pnpm run build before this test').toBe(true);
    rig = makeRig();
    const { baseUrl } = await start(environment(rig.files, rig.files.state));
    const response = await fetch(`${baseUrl}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  }, 30000);

  it('refuses to start without its owner credential, and says which setting is missing', async () => {
    rig = makeRig();
    const env = environment(rig.files, rig.files.state);
    delete env['PROVISIONING_OWNER_CREDENTIAL_FILE'];
    await expect(start(env)).rejects.toThrow(/PROVISIONING_OWNER_CREDENTIAL_FILE/);
  }, 30000);
});
