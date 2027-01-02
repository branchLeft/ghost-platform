import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSendArrival } from 'ghost-platform-broker/demo-arrival';
import { createTunnelBroker } from 'ghost-platform-broker/demo-broker';
import { issueDemoGate } from 'ghost-platform-broker/demo-gate';
import { runLifecyclePass, writeHeartbeat } from 'ghost-platform-broker/lifecycle';
import { assertOwnerDueDiligenceEmail } from 'ghost-platform-broker/owner-due-diligence';
import { FileMailSink } from 'ghost-platform-broker/mail-sink-files';
import { ControllerFactStore, ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createPortalPool } from '../shell/pool.js';
import {
  LIFECYCLE_VARIABLES,
  LifecycleConfigError,
  loadLifecycleConfig,
  type LifecycleConfig,
} from './config.js';
import { BreakGlassKeyError, readBreakGlassPublicKey } from './breakGlassKey.js';
import { EstateFileError, parseEstate } from './estate.js';
import { createTrialArrivalSender } from './arrivalMail.js';
import { prospectWiring } from './prospectWiring.js';
import { writeDemoBindings } from './demoBindingsFile.js';
import { createOwnerMailer } from './ownerMailer.js';
import { fileHoldLedger } from './promotionMail.js';
import { promotionStepsEnabled, runPromotionPass, unbuiltMailQueue } from './promotionPass.js';

// One pass of the demo lifecycle worker, then exit: a systemd timer runs it again.
// Exit 0 when the pass reached its end (whatever each demo ended as, or another
// pass held the guard); 2 when the configuration, the key or the estate is unusable;
// 1 when the pass itself failed (the database could not be read, the guard or the
// heartbeat failed). A failed pass writes no heartbeat. Every line carries a name or
// a code, never a value: not an address, a passphrase, a path, a key or a database URL.

/** The broker's signing key is exactly this many raw bytes. */
const SIGNING_KEY_BYTES = 32;
/** The pass's own pacing against the demo host. */
const POLL_INTERVAL_MS = 2000;
const PROVISION_TIMEOUT_MS = 300_000;
const RESEND_LIMIT = 2;

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'non-error');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function loadInputs(): {
  config: LifecycleConfig;
  key: Buffer;
  estate: ReturnType<typeof parseEstate>;
} {
  const config = loadLifecycleConfig(process.env);
  const key = readFileSync(config.brokerKeyFile);
  if (key.length !== SIGNING_KEY_BYTES) throw new Error('the broker signing key is not 32 bytes');
  // Named but unreadable or not an Ed25519 public key: the start stops here, before any demo is touched.
  const breakGlassPublicKey =
    config.breakGlassPublicKeyFile === undefined
      ? undefined
      : readBreakGlassPublicKey(config.breakGlassPublicKeyFile);
  const estate = {
    ...parseEstate(readFileSync(config.estateFile, 'utf8')),
    ...(breakGlassPublicKey !== undefined && { breakGlassPublicKey }),
  };
  return { config, key, estate };
}

async function main(): Promise<number> {
  let inputs: ReturnType<typeof loadInputs>;
  try {
    inputs = loadInputs();
  } catch (error) {
    const names =
      error instanceof LifecycleConfigError
        ? error.variables
        : error instanceof EstateFileError
          ? error.keys
          : error instanceof BreakGlassKeyError
            ? [LIFECYCLE_VARIABLES.breakGlassPublicKeyFile]
            : [];
    writeLine(JSON.stringify({ event: 'lifecycle_inputs_unusable', error: nameOf(error), names }));
    return 2;
  }
  const { config, key, estate } = inputs;

  const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
  try {
    const store = new ProvisionerDb(pool);
    const ownerMailer = createOwnerMailer(config.smtp);
    // Nothing is passed for a real prospect unless the setting names someone: then
    // a real address is refused before anything is sent.
    const prospect = prospectWiring(config.arrivalAccepts, config.trialPageUrl, (trialPageUrl) =>
      createTrialArrivalSender({
        mailer: ownerMailer,
        demoZone: estate.zones.demoZone,
        trialPageUrl,
      })
    );
    const sendArrival = createSendArrival({
      sink: new FileMailSink(config.sinkDir, Date.now),
      ownerCopy: {
        mailer: ownerMailer,
        ownerEmail: assertOwnerDueDiligenceEmail(config.ownerEmail),
        log: writeLine,
      },
      ...prospect,
      log: writeLine,
    });
    const demoBroker = createTunnelBroker({ baseUrl: config.brokerUrl, privateKeyRaw: key });
    await runLifecyclePass({
      store,
      keys: { store, broker: demoBroker },
      provision: {
        store,
        broker: demoBroker,
        estate,
        // The sealed approved list only; unset means nobody.
        trustedPictures: config.trustedPicturesAccepts,
        gate: issueDemoGate,
        sleep,
        nowMs: Date.now,
        pollIntervalMs: POLL_INTERVAL_MS,
        provisionTimeoutMs: PROVISION_TIMEOUT_MS,
        resendLimit: RESEND_LIMIT,
        sendArrival,
        log: writeLine,
      },
      slots: config.slots,
      nowMs: Date.now,
      writeHeartbeat: (heartbeat) => writeHeartbeat(config.stateDir, heartbeat),
      log: writeLine,
    });
    if (config.demoBindingsFile !== undefined) {
      // The held demos, for the promotion controller to read. Absent setting: nothing is written.
      writeDemoBindings(config.demoBindingsFile, await store.boundDemos());
    }
    if (promotionStepsEnabled(process.env)) {
      await runPromotionPass({
        facts: new ControllerFactStore(pool),
        store,
        broker: createTunnelBroker({ baseUrl: config.brokerUrl, privateKeyRaw: key }),
        queue: unbuiltMailQueue,
        ledger: fileHoldLedger(join(config.stateDir, 'promotion-holds.json')),
        nowMs: Date.now,
        log: writeLine,
      });
    }
    return 0;
  } catch (error) {
    writeLine(JSON.stringify({ event: 'lifecycle_pass_failed', error: nameOf(error) }));
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// An explicit exit: a kept-alive connection to the demo host must not hold the pass open.
process.exit(await main());
