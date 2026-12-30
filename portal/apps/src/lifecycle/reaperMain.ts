import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTunnelBroker } from 'ghost-platform-broker/demo-broker';
import { slotOfBinding, sweepOnce } from 'ghost-platform-broker/demo-reaper';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createPortalPool } from '../shell/pool.js';
import { LifecycleConfigError, loadLifecycleConfig, type LifecycleConfig } from './config.js';
import { REAPER_METRIC_FILE, successMetricText, sweepSucceeded } from './reaperSuccess.js';

// One sweep of the demo reaper, then exit: a systemd timer runs it again.
// Exit 0 when the sweep reached its end; 2 when the configuration or the key is unusable;
// 1 when the sweep itself failed. The success time is written only by a sweep that left no
// lease behind (see sweepSucceeded). Every line carries a name or a code, never a value.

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

/** Replaces the metric file in one step, so the collector never reads a half-written file. */
function writeSuccess(stateDir: string, nowSeconds: number): void {
  const path = join(stateDir, REAPER_METRIC_FILE);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, successMetricText(nowSeconds), { mode: 0o644 });
  renameSync(temporary, path);
}

async function main(): Promise<number> {
  let inputs: ReturnType<typeof loadInputs>;
  try {
    inputs = loadInputs();
  } catch (error) {
    const names = error instanceof LifecycleConfigError ? error.variables : [];
    writeLine(JSON.stringify({ event: 'reaper_inputs_unusable', error: nameOf(error), names }));
    return 2;
  }
  const { config, key } = inputs;

  const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
  try {
    const store = new ProvisionerDb(pool);
    const report = await sweepOnce({
      store,
      broker: createTunnelBroker({ baseUrl: config.brokerUrl, privateKeyRaw: key }),
      places: config.slots.length,
      slotOf: slotOfBinding(store),
      // The success time is written below, not by the sweep's own ping.
      ping: async () => undefined,
      log: writeLine,
    });
    if (sweepSucceeded(report)) {
      writeSuccess(config.stateDir, Math.floor(Date.now() / 1000));
      writeLine(JSON.stringify({ event: 'reaper_sweep_succeeded', demos: report.outcomes.size }));
    } else {
      writeLine(JSON.stringify({ event: 'reaper_sweep_not_succeeded', skipped: report.skipped }));
    }
    return 0;
  } catch (error) {
    writeLine(JSON.stringify({ event: 'reaper_sweep_failed', error: nameOf(error) }));
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// An explicit exit: a kept-alive connection to the demo host must not hold the sweep open.
process.exit(await main());
