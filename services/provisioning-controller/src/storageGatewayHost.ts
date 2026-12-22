import { randomBytes } from 'node:crypto';
import { PermanentStepError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';
import type { GatewayHandOver } from './gatewayHandOver.js';
import { tenantOf } from './gatewayHandOver.js';
import { httpsWire, StorageGatewayAdmin } from './storageGatewayAdmin.js';
import type { StorageGatewayConfig } from './storageGatewayConfig.js';
import type { StatusClaims } from './tenantEntryHost.js';

/**
 * The adapter for the `storage-gateway` entry point. It serves `mint-media-credential` and nothing
 * else: any other step is refused by name, and the two departure steps on this entry point stay
 * refused until their own change.
 *
 * A mint first looks for the tenant's copy. With one held, the step is done and nothing is sent. With
 * none, the app host is asked whether the site already has its secrets: if it does, the step is done
 * and nothing is sent, because the working key is in those secrets. Otherwise the folder's keys are
 * disabled, and one key is minted, so a run that died after the gateway answered (and lost the
 * answer) leaves one live key, never two. The answer is held, then the step completes.
 *
 * `holds` answers the executor for a recorded mint: true while a copy is held or the site has its
 * secrets, false otherwise, so that a copy lost before the secrets were written mints again. A
 * throw counts as false there.
 */

export const MINT_STEP = 'mint-media-credential';

const FOLDER = /^[A-Za-z0-9_-]{16,128}$/;
const BUCKET = /^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export interface StorageGatewayHostOptions {
  readonly admin: StorageGatewayAdmin;
  readonly handOver: GatewayHandOver;
  /** The upload ceiling every mint carries, in MiB; from the configuration, never guessed. */
  readonly uploadCeilingMib: number;
  /** Asked, by slot, whether the site already has its secrets before a key is disabled or made. */
  readonly appHost: Pick<StatusClaims, 'statusOf'>;
}

export class StorageGatewayHost implements HostEntryPoint {
  constructor(private readonly options: StorageGatewayHostOptions) {}

  /**
   * The app host's answer for a slot: the site has its secrets when the slot is claimed and its
   * secrets file is in place. Only `claimed` and `secrets` are read; any failure throws.
   */
  private async siteHasSecrets(slot: string): Promise<boolean> {
    const status = await this.options.appHost.statusOf(slot);
    return status.claimed && status.secrets;
  }

  /**
   * Asked by the executor for a recorded step. Any other step has no opinion, so it holds. A mint
   * holds while a usable copy is held or the site has its secrets. Without a slot to ask about it
   * does not hold, and it runs again to be refused by name.
   */
  async holds(request: StepRequest): Promise<boolean> {
    if (request.id !== MINT_STEP) return true;
    const tenant = tenantOf(request);
    if (await this.options.handOver.has(tenant)) return true;
    const slot = request.inputs['slot'];
    if (typeof slot !== 'string' || slot === '') return false;
    return this.siteHasSecrets(slot);
  }

  async run(request: StepRequest): Promise<void> {
    if (request.id !== MINT_STEP) {
      throw new PermanentStepError(`the storage-gateway host does not serve step ${request.id}`);
    }
    const folder = request.inputs['prefix'];
    const bucket = request.inputs['bucket'];
    if (typeof folder !== 'string' || !FOLDER.test(folder)) {
      throw new PermanentStepError(`step ${request.id} has no media folder the gateway accepts`);
    }
    if (typeof bucket !== 'string' || !BUCKET.test(bucket)) {
      throw new PermanentStepError(`step ${request.id} has no media bucket the gateway accepts`);
    }
    const tenant = tenantOf(request);

    if (await this.options.handOver.has(tenant)) return;

    // Nothing usable is held. A lost copy is not a lost site: the app host is asked first. Its
    // reply's failure throws, and the step is tried again with nothing sent.
    const slot = request.inputs['slot'];
    if (typeof slot !== 'string' || slot === '') {
      throw new PermanentStepError(`step ${request.id} has no slot to ask the app host about`);
    }
    // The site already has its secrets, so the working key is in them: nothing is minted or sent.
    if (await this.siteHasSecrets(slot)) return;

    // Anything left of an earlier attempt is removed, the folder's keys are disabled, and only then
    // is a key minted: the answer is held before the step completes.
    await this.options.handOver.discard(tenant);
    await this.options.admin.disableFolder(folder);
    const minted = await this.options.admin.mint({
      folder,
      bucket,
      uploadCeilingMib: this.options.uploadCeilingMib,
    });
    await this.options.handOver.store(tenant, minted);
  }
}

/** The host for a configured `storageGateway` section, over HTTPS with the configured CA. */
export function storageGatewayHostFor(
  config: StorageGatewayConfig,
  handOver: GatewayHandOver,
  appHost: Pick<StatusClaims, 'statusOf'>
): StorageGatewayHost {
  const admin = new StorageGatewayAdmin({
    wire: httpsWire(new URL(config.adminUrl), config.caFile),
    keyFile: config.keyFile,
    now: () => Date.now(),
    nonce: () => randomNonce(),
  });
  return new StorageGatewayHost({
    admin,
    handOver,
    uploadCeilingMib: config.uploadCeilingMib,
    appHost,
  });
}

const randomNonce = (): string => randomBytes(16).toString('base64url');
