import { PermanentStepError } from './errors.js';
import {
  HostProofRefusedError,
  hostRefusalWord,
  readOfflineProof,
  type ProofObjectStore,
} from './offlineProof.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';
import type { SlotKeys } from './slotKeys.js';
import type { SshEntryReply, SshEntryTransport } from './sshEntryTransport.js';
import { ENTRY_EXIT } from './tenantEntryHost.js';

/**
 * The first deploy, run over the slot's own forced command. The slot's key (made by the
 * controller, sent once by the entry point's `key` verb) is bound by the host to one stack, so the
 * stack is not named here and cannot be: the only thing the call carries is one image reference on
 * standard input. The host's wrapper verifies the image's attestation before it writes the pin.
 *
 * It serves `first-deploy` and passes every other step to its fallback. The image is the register's
 * digest on the fixed tenant image name; nothing typed at a run reaches it.
 *
 * When `requireImage` is on, the first deploy first asks the host (`status` with the image) whether
 * it already holds that image, and refuses before anything is started when it does not, or when
 * it does not say. Creation never fetches the image: `prefetchTenantImage` is the only way one is
 * fetched, and nothing calls it yet.
 */

/** The tenant image's registry name; the host's register of attested images names the same one. */
export const TENANT_IMAGE = 'ghcr.io/branchleft/ghost-tenant';
/** The account the slot keys are installed under on the app host. */
export const DEPLOY_ACCOUNT = 'deploy';

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The host's answer about one image: held, not held, or no `image=` line the controller can read. */
export type HostImage = 'present' | 'absent' | 'unreported';

/**
 * Reads the host's `image=` line out of a status reply. Exactly one `image=yes` or `image=no` line
 * is an answer; no such line (an older host), two of them, or any other value is `unreported`, and
 * an unreported image is never taken as present.
 */
export function hostImageOf(stdout: string): HostImage {
  const values = stdout
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.startsWith('image='))
    .map((line) => line.slice('image='.length));
  if (values.length !== 1) return 'unreported';
  if (values[0] === 'yes') return 'present';
  if (values[0] === 'no') return 'absent';
  return 'unreported';
}

/** What the deploy call needs from the ssh transport: the program's exit code, or a thrown error. */
export interface DeployTransport {
  deploy(keyFile: string, user: string, image: string): Promise<number>;
  statusWithImage(slug: string, image: string): Promise<SshEntryReply>;
  prefetch(slug: string, image: string): Promise<SshEntryReply>;
}

export interface SlotDeployHostOptions {
  readonly transport: DeployTransport;
  readonly keys: Pick<SlotKeys, 'privateKeyPath'>;
  /** Serves every step but `first-deploy`. */
  readonly fallback: HostEntryPoint;
  /** The `sshEntry.requireImageBeforeDeploy` setting: off unless the deployment turns it on. */
  readonly requireImage?: boolean;
  /**
   * The offline attestation check (`sshEntry.offlineAttestation`): off unless configured. When set,
   * the first deploy first reads the image's proof from the release-records store and sends it to
   * the host's `prefetch`, and stops by name if the proof is refused or the host does not pass it.
   */
  readonly offlineAttestation?: {
    readonly store: ProofObjectStore;
    readonly transport: Pick<SshEntryTransport, 'prefetchWithProof'>;
  };
}

/**
 * Asks one app host to fetch a tenant image ahead of time, by digest. Resolves only on the host's
 * `prefetch=done` with exit 0; `refused: image-reference` (exit 1) is permanent, `failed: pull`
 * (exit 4) is retried. It has no caller yet: site creation must not fetch, so nothing in the plan
 * calls this.
 */
export function prefetchTenantImage(
  transport: Pick<DeployTransport, 'prefetch'>,
  slot: string,
  digest: string
): Promise<void> {
  if (!IMAGE_DIGEST.test(digest)) {
    return Promise.reject(
      new PermanentStepError('the image digest is not sha256 with 64 hex digits')
    );
  }
  return transport.prefetch(slot, `${TENANT_IMAGE}@${digest}`).then((reply) => {
    if (reply.code === 0 && reply.stdout.split('\n').includes('prefetch=done')) return;
    if (reply.code === 1) {
      throw new PermanentStepError('the host refused the image reference (exit 1)');
    }
    throw new Error(`the host did not confirm the prefetch (exit ${String(reply.code)})`);
  });
}

export class SlotDeployHost implements HostEntryPoint {
  constructor(private readonly options: SlotDeployHostOptions) {}

  async run(request: StepRequest): Promise<void> {
    if (request.id !== 'first-deploy') return this.options.fallback.run(request);
    const slot = request.inputs['slot'];
    if (typeof slot !== 'string' || slot === '') {
      throw new PermanentStepError(`step ${request.id} has no slot to act on`);
    }
    const digest = request.inputs['imageDigest'];
    if (typeof digest !== 'string' || !IMAGE_DIGEST.test(digest)) {
      throw new PermanentStepError('the register holds no image digest for the first deploy');
    }
    const image = `${TENANT_IMAGE}@${digest}`;
    if (this.options.offlineAttestation !== undefined) {
      await this.passOfflineProof(slot, digest, image, this.options.offlineAttestation);
    }
    if (this.options.requireImage === true) await this.requireHeldImage(slot, image);
    const keyFile = await this.options.keys.privateKeyPath(slot);
    const code = await this.options.transport.deploy(keyFile, DEPLOY_ACCOUNT, image);
    if (code === 0) return;
    // The wrapper exits 1 for a refusal or a failed start it rolled back, and 2 for usage; neither
    // gets better by being repeated. Anything else (sudo, the shell) is tried again.
    if (code === 1 || code === 2) {
      throw new PermanentStepError(
        `the deploy command refused or failed the first deploy (exit ${String(code)}); see the host journal`
      );
    }
    throw new Error(`the deploy command failed (exit ${String(code)})`);
  }

  /**
   * Reads the image's proof, then has the host verify it offline through `prefetch`. Any refusal of
   * the proof stops the plan before the host is asked; a host that does not pass it stops the plan
   * by the host's own word. Only the host's `prefetch=done` with exit 0 lets the deploy go on.
   */
  private async passOfflineProof(
    slot: string,
    digest: string,
    image: string,
    attestation: NonNullable<SlotDeployHostOptions['offlineAttestation']>
  ): Promise<void> {
    const proof = await readOfflineProof(attestation.store, digest);
    const reply = await attestation.transport.prefetchWithProof(slot, image, proof);
    const lines = reply.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
    if (reply.code === 0 && lines.includes('prefetch=done')) {
      // A pass is the host's own line for this digest; `prefetch=done` alone is not a pass.
      if (lines.includes(`attestation=pass digest=${digest}`)) return;
      throw new PermanentStepError(
        `the app host did not print attestation=pass for ${digest}; the first deploy was not started.`
      );
    }
    if (reply.code === 1) {
      throw new HostProofRefusedError(hostRefusalWord(reply.stdout, reply.stderr));
    }
    throw new Error(`the app host did not confirm the offline proof (exit ${String(reply.code)})`);
  }

  /** Refuses, before any deploy starts, unless the host reports that it holds `image`. */
  private async requireHeldImage(slot: string, image: string): Promise<void> {
    const reply = await this.options.transport.statusWithImage(slot, image);
    if (reply.code === 1) {
      throw new PermanentStepError(
        'the app host refused the image reference in its status check (exit 1); nothing has been started.'
      );
    }
    if (reply.code !== ENTRY_EXIT.done) {
      throw new Error(
        `the app host could not say whether it holds the image (exit ${String(reply.code)})`
      );
    }
    const held = hostImageOf(reply.stdout);
    if (held === 'present') return;
    if (held === 'absent') {
      throw new PermanentStepError(
        `the app host does not hold ${image}, so the first deploy was not started: the image must be on the host before a site is created. Nothing has been started.`
      );
    }
    throw new PermanentStepError(
      `the app host did not report whether it holds ${image} (no image= line: an older host that does not answer the image check). The first deploy was not started, and an unreported image is not taken as present.`
    );
  }
}
