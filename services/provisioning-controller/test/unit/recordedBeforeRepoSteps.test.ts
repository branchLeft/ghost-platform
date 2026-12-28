import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStateStore, STEP_IDS, executeOnboarding, planOnboarding } from '../../src/index.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

/**
 * A run recorded before the repository-shaped steps were removed. Every step below was planned
 * for `ENTRY` by the plan on origin/main (9b7180b6), in that plan's order, and its input digest
 * is the digest that plan recorded. The three marked `removed` no longer exist in the plan; their
 * history must be read and ignored, never refused. The digests were computed from the inputs the
 * old plan built, with `digestOf`'s own rule (sorted [key, value] pairs, JSON, sha256).
 */
const RECORDED_BEFORE: readonly (readonly [id: string, digest: string, removed?: true])[] = [
  [
    'confirm-register-assignment',
    '720d9c136515426196b154f79141a02595c08041be0fd8ad156377545112244c',
  ],
  [
    'escrow-stack-passphrase',
    'ef185b8be6e884b731bf59bc0db765ce7b2e40dd9e035e8d1c2c3eba193335f1',
    true,
  ],
  ['create-database', '9298078973b0550f7f2ed22129dba3a277fcc063cee3699d47d27390ff0edce5'],
  ['mint-media-credential', '611727b897f4a5205a81ce23f5ad48f6c110b5a25c7cfa2404fe571c5e8adcb7'],
  [
    'mint-state-credential',
    '11b1203dbea983dec814f2cb50047680c6509f12acf13b8369e76d98ccdf6aa2',
    true,
  ],
  ['render-host-secrets', '5785de0af2e0c68edb227a9de66d6a42892fc4500b38bb40b00f31896c355f27'],
  ['render-compose-file', '5785de0af2e0c68edb227a9de66d6a42892fc4500b38bb40b00f31896c355f27'],
  ['register-host-keys', '65989e7dc1f6953f53835e8dc81a010dd11a67d698c88eb9c0c82c19c2e31742'],
  ['create-app-host-slot', '5785de0af2e0c68edb227a9de66d6a42892fc4500b38bb40b00f31896c355f27'],
  ['push-first-commit', '97abd7916c65d700c323bf9684e9d61ac7238e5b319bc582627b5795ad01ab97', true],
  ['publish-mail-dns', '00c4ebe9924538326bf5f4dc8f12922d7db762f32dab21734fbd229acd204a2f'],
  ['first-deploy', '5785de0af2e0c68edb227a9de66d6a42892fc4500b38bb40b00f31896c355f27'],
  ['create-owner-account', '19ec59d3ac5dd4c5070df2d2a67966159cc62d4350a0f45a41697384911aef31'],
  ['publish-hostnames', '41a54cbb1c98132cf3140cd8f472b6f33e38820e49d9a8b68b6244bf2bc1e25b'],
  ['enrol-backups', '11f9b9f3ca9e0cc7571a72a54fa41edf50118d9e8da0706d88ff885968964323'],
];

const RETAINED = RECORDED_BEFORE.filter(([, , removed]) => removed !== true);

const at = '2026-12-01T00:00:00.000Z';
const line = (record: Record<string, unknown>): string =>
  JSON.stringify({ at, approvalId: APPROVAL.approvalId, ...record });

/** The history file the old plan's run wrote: started and complete for every step, then run-complete. */
const recordedFile = (): string =>
  [
    ...RECORDED_BEFORE.flatMap(([id, digest]) => {
      const key = `${ENTRY.tenantId}/${id}`;
      return [
        line({ event: 'started', key, inputDigest: digest, attempt: 1 }),
        line({ event: 'complete', key, inputDigest: digest, attempt: 1 }),
      ];
    }),
    line({ event: 'run-complete' }),
  ].join('\n') + '\n';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pc-recorded-'));
  file = join(dir, 'state.jsonl');
  await writeFile(file, recordedFile(), { mode: 0o600 });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('a run recorded before the repository-shaped steps were removed', () => {
  it('keeps every remaining step at the key it was recorded under, and at its recorded digest or the prior digest that stands for it', async () => {
    const world = new World();
    const plan = await planOnboarding(APPROVAL.approvalId, world.ports(new FileStateStore(file)));
    for (const [id, digest] of RETAINED) {
      const step = plan.steps.find((s) => s.id === id);
      expect(step?.key, id).toBe(`${ENTRY.tenantId}/${id}`);
      // A step whose inputs carried the host's port and uid has a new digest now; the one it was
      // recorded under is the plan's `priorDigest`, which the executor takes as the same step.
      expect([step?.inputDigest, step?.priorDigest], id).toContain(digest);
    }
    expect(plan.steps.map((s) => s.id).filter((id) => RETAINED.some(([r]) => r === id))).toEqual(
      RETAINED.map(([id]) => id)
    );
    expect(plan.steps.map((s) => s.id)).toEqual([...STEP_IDS]);
  });

  it('reads as complete after the change: every remaining step is skipped, none is run again', async () => {
    const world = new World();
    const result = await executeOnboarding(
      APPROVAL.approvalId,
      world.ports(new FileStateStore(file))
    );

    expect(result.status).toBe('complete');
    expect(result.stoppedAt).toBeUndefined();
    expect(result.ran).toEqual([`${ENTRY.tenantId}/confirm-import-status`]);
    expect(result.skipped).toEqual(RETAINED.map(([id]) => `${ENTRY.tenantId}/${id}`));
    expect(world.calls.map((c) => c.request.id)).toEqual(['confirm-import-status']);
  });
});
