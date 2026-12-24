import { PermanentStepError } from './errors.js';
import type { HostEntryPoint, StepRequest } from './executePorts.js';
import { tenantOf } from './ownerAddresses.js';
import type { TenantRegisterReader } from './ports.js';

/**
 * Serves `confirm-register-assignment` when the register comes from the portal database: the step's
 * inputs (the slot, the media bucket and the media folder) must be the ones the row holds now. The
 * row is read again here, for the tenant the step's key names, so a row that changed after the plan
 * was made stops the run before anything is sent to a host.
 *
 * A refusal names the field and never a value: none of the three is a secret, but a message that
 * carries none keeps the step's log as quiet as the other steps'.
 */
export class ConfirmRegisterHost implements HostEntryPoint {
  constructor(private readonly register: TenantRegisterReader) {}

  async run(request: StepRequest): Promise<void> {
    if (request.id !== 'confirm-register-assignment') {
      throw new PermanentStepError(`the register confirmation does not serve step ${request.id}`);
    }
    const row = await this.register.read(tenantOf(request));
    if (row === undefined) {
      throw new PermanentStepError(
        `${request.id} finds no register row for the tenant; nothing is sent to a host`
      );
    }
    const expected: readonly [field: string, input: string, now: string][] = [
      ['slot', 'slot', row.appHostSlot],
      ['bucket', 'bucket', row.mediaBucket],
      ['folder', 'folder', row.mediaFolder],
    ];
    for (const [field, input, now] of expected) {
      if (request.inputs[input] !== now) {
        throw new PermanentStepError(
          `${request.id}: the register row's ${field} is not the one the plan was made for; nothing is sent to a host`
        );
      }
    }
  }
}
