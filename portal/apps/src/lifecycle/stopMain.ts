import { readFileSync } from 'node:fs';
import { createTunnelBroker } from 'ghost-platform-broker/demo-broker';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createPortalPool } from '../shell/pool.js';
import { LifecycleConfigError, loadLifecycleConfig, type LifecycleConfig } from './config.js';
import { runStopPass } from './stopPass.js';

// One pass of the owner's stop requests, then exit: a systemd timer runs it again.
// Exit 0 when the pass reached its end (whatever each stop ended as, or another stop
// pass held the lock); 2 when the configuration or the signing key is unusable; 1 when
// the pass itself failed. Every line carries a name or a code, never a value.

/** The broker's signing key is exactly this many raw bytes. */
const SIGNING_KEY_BYTES = 32;

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'non-error');

function loadInputs(): { config: LifecycleConfig; key: Buffer } {
  const config = loadLifecycleConfig(process.env);
  const key = readFileSync(config.brokerKeyFile);
  if (key.length !== SIGNING_KEY_BYTES) throw new Error('the broker signing key is not 32 bytes');
  return { config, key };
}

async function main(): Promise<number> {
  let inputs: ReturnType<typeof loadInputs>;
  try {
    inputs = loadInputs();
  } catch (error) {
    const names = error instanceof LifecycleConfigError ? error.variables : [];
    writeLine(JSON.stringify({ event: 'stop_inputs_unusable', error: nameOf(error), names }));
    return 2;
  }
  const { config, key } = inputs;

  const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
  try {
    await runStopPass({
      db: new ProvisionerDb(pool),
      broker: createTunnelBroker({ baseUrl: config.brokerUrl, privateKeyRaw: key }),
      writeLine,
    });
    return 0;
  } catch (error) {
    writeLine(JSON.stringify({ event: 'stop_pass_failed', error: nameOf(error) }));
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// An explicit exit: a kept-alive connection to the demo host must not hold the pass open.
process.exit(await main());
