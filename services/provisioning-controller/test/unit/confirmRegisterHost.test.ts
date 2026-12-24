import { describe, expect, it } from 'vitest';
import {
  ConfirmRegisterHost,
  PermanentStepError,
  type RegisterEntry,
  type StepRequest,
  type TenantRegisterReader,
} from '../../src/index.js';

const ROW: RegisterEntry = {
  tenantId: '22222222-2222-4222-8222-222222222222',
  mediaFolder: 'herald-media-opaque',
  stateFolder: 'Qm7rWk2sHn4d',
  mediaBucket: 'branchleft-media-herald',
  appHostSlot: 'app-t1-7',
  slug: 'the-herald',
  hostnames: ['the-herald.sites.publicpress.co.uk'],
  mail: false,
  mediaMode: 's3',
};

const readerOf = (row: RegisterEntry | undefined): TenantRegisterReader => ({
  read: async () => row,
});

/** The step the plan makes: the slot, the bucket and the folder the row held when it was planned. */
const confirm = (inputs: Record<string, unknown>): StepRequest =>
  ({
    key: `${ROW.tenantId}/confirm-register-assignment`,
    id: 'confirm-register-assignment',
    inputs,
    idempotencyKey: 'test',
    attempt: 1,
  }) as unknown as StepRequest;

const PLANNED = {
  slot: 'app-t1-7',
  bucket: 'branchleft-media-herald',
  folder: 'herald-media-opaque',
};

describe('ConfirmRegisterHost: the step confirms the row as it is now', () => {
  it('passes when the row still holds the slot, bucket and folder the plan was made for', async () => {
    const host = new ConfirmRegisterHost(readerOf(ROW));
    await expect(host.run(confirm(PLANNED))).resolves.toBeUndefined();
  });

  it('refuses a tenant with no register row, and names nothing from the step', async () => {
    const host = new ConfirmRegisterHost(readerOf(undefined));
    const attempt = host.run(confirm(PLANNED));
    await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
    await expect(attempt).rejects.toThrow(/no register row/);
  });

  it.each([
    ['slot', { ...PLANNED, slot: 'app-t1-8' }],
    ['bucket', { ...PLANNED, bucket: 'branchleft-media-other' }],
    ['folder', { ...PLANNED, folder: 'some-other-folder' }],
  ])(
    'refuses a row whose %s differs, naming the field and not the value',
    async (field, inputs) => {
      const host = new ConfirmRegisterHost(readerOf(ROW));
      const attempt = host.run(confirm(inputs));
      await expect(attempt).rejects.toBeInstanceOf(PermanentStepError);
      await expect(attempt).rejects.toThrow(`the register row's ${field} is not`);
      await expect(attempt).rejects.not.toThrow(
        /app-t1-8|branchleft-media-other|some-other-folder/
      );
    }
  );
});
