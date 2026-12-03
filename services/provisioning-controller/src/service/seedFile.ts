import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { zUuid } from '../generated/zod.gen.js';

/**
 * The seed: promotion requests the owner's deployment records once, so a
 * test tenant's Essentials request exists for the owner to approve without
 * anyone typing a command. The file is in the repository and delivered by
 * the deployment, not made by a person. Each entry is recorded only if the
 * tenant holds no request of that tier yet (see `ProvisioningStore.seedRequest`).
 */

const zSeed = z.strictObject({
  requests: z.array(z.strictObject({ tenantId: zUuid, tier: z.literal('essentials') })),
});

export interface SeedRequest {
  readonly tenantId: string;
  readonly tier: 'essentials';
}

export class SeedFileError extends Error {
  constructor(readonly problem: string) {
    super(`the seed cannot be used: ${problem}`);
    this.name = 'SeedFileError';
  }
}

const GROUP_OR_OTHER_WRITE = 0o022;

/**
 * Reads the seed from the opened file, so nothing can be swapped in after the
 * check. A link, anything but a regular file, and a file another user could
 * write are refused: whoever can write it decides which requests exist.
 */
export function readSeed(path: string): readonly SeedRequest[] {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new SeedFileError('it cannot be opened');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new SeedFileError('it is not a regular file');
    if ((info.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      throw new SeedFileError('other users can write it');
    }
    return entries(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function entries(text: string): readonly SeedRequest[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SeedFileError('it is not JSON');
  }
  const parsed = zSeed.safeParse(json);
  if (!parsed.success) throw new SeedFileError('it does not have the shape of a seed');
  const seen = new Set<string>();
  for (const request of parsed.data.requests) {
    if (seen.has(request.tenantId)) throw new SeedFileError('a tenant appears twice');
    seen.add(request.tenantId);
  }
  return parsed.data.requests;
}
