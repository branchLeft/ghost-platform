// The retry's allow path when the verdict is 'allow' but the promotion is not
// done yet, and when another owner seals a refusal while this owner's
// promotions are still running. Each keeps the bytes and the other holds.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry, HOLD_STILL_PENDING } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');
const { REFUSED_SUFFIX } = require('../../src/quarantine.js');

const OWNER = 'LocalImagesStorage:/var/lib/ghost/content/images';

let tmpDir: string;
let quarantinePath: string;
const registries: Array<{ stopAll(): void }> = [];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-allow-branches-test-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  vi.useRealTimers();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function build() {
  const registry = new HoldRegistry({
    checks: [
      {
        kind: 'media',
        blocking: true,
        async run() {
          return { classification: 'clean', evidence: 'x', source: 'test' };
        },
      },
    ],
    policy: { decide: () => 'allow' },
    quarantinePath,
    owner: OWNER,
    computeDigest: digestBytes,
    retryIntervalMs: 5,
    maxRetryIntervalMs: 5,
    orphanMinAgeMs: 1,
    logger: { error: () => {} },
  });
  registries.push(registry);
  return registry;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe('an allow verdict that leaves some promotions waiting', () => {
  it('keeps only the still-waiting hold, and does not ask the finished one again', async () => {
    const registry = build();
    const bytes = Buffer.from('allowed-but-waiting');
    const digest = digestBytes(bytes);
    const waitingOnAllow = vi.fn(async () => HOLD_STILL_PENDING);
    const finishedOnAllow = vi.fn(async () => undefined);

    await registry.hold(digest, bytes, {
      targetPath: 'waits.png',
      onAllow: waitingOnAllow,
      onRefuse: () => {},
    });
    await registry.hold(digest, bytes, {
      targetPath: 'done.png',
      onAllow: finishedOnAllow,
      onRefuse: () => {},
    });
    await settle();

    expect(waitingOnAllow).toHaveBeenCalled();
    expect(finishedOnAllow).toHaveBeenCalledTimes(1);
    expect(registry.isPending(digest)).toBe(true);
    expect(waitingOnAllow.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('a refusal sealed by another owner while promotions run', () => {
  it('stops before the next promotion and refuses every hold instead', async () => {
    const registry = build();
    const bytes = Buffer.from('sealed-mid-promotion');
    const digest = digestBytes(bytes);
    const secondOnAllow = vi.fn(async () => undefined);
    const firstOnRefuse = vi.fn(async () => {});
    const secondOnRefuse = vi.fn(async () => {});

    await registry.hold(digest, bytes, {
      targetPath: 'first.png',
      onAllow: async () => {
        // Another owner seals the refusal while this promotion is awaiting.
        await fs.writeFile(path.join(quarantinePath, `${digest}${REFUSED_SUFFIX}`), '{}');
        return undefined;
      },
      onRefuse: firstOnRefuse,
    });
    await registry.hold(digest, bytes, {
      targetPath: 'second.png',
      onAllow: secondOnAllow,
      onRefuse: secondOnRefuse,
    });
    await settle();

    expect(secondOnAllow).not.toHaveBeenCalled();
    expect(firstOnRefuse).toHaveBeenCalledTimes(1);
    expect(secondOnRefuse).toHaveBeenCalledTimes(1);
    expect(registry.isPending(digest)).toBe(false);
  });
});

describe('the retry’s own outcomes', () => {
  it('releases a single hold whose promotion finished, and keeps the bytes of nothing', async () => {
    const registry = build();
    const bytes = Buffer.from('allowed-and-done');
    const digest = digestBytes(bytes);
    const onAllow = vi.fn(async () => undefined);

    await registry.hold(digest, bytes, { targetPath: 'done.png', onAllow, onRefuse: () => {} });
    await settle();

    expect(onAllow).toHaveBeenCalledTimes(1);
    expect(registry.isPending(digest)).toBe(false);
  });

  it('backs off and retries when the verdict is still a hold, then allows', async () => {
    const decide = vi.fn().mockReturnValueOnce('hold').mockReturnValue('allow');
    const registry = new HoldRegistry({
      checks: [
        {
          kind: 'media',
          blocking: true,
          async run() {
            return { classification: 'clean', evidence: 'x', source: 'test' };
          },
        },
      ],
      policy: { decide },
      quarantinePath,
      owner: OWNER,
      computeDigest: digestBytes,
      retryIntervalMs: 5,
      maxRetryIntervalMs: 20,
      orphanMinAgeMs: 1,
      logger: { error: () => {} },
    });
    registries.push(registry);
    const bytes = Buffer.from('held-then-allowed');
    const digest = digestBytes(bytes);
    const onAllow = vi.fn(async () => undefined);

    await registry.hold(digest, bytes, { targetPath: 'later.png', onAllow, onRefuse: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(decide.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(onAllow).toHaveBeenCalledTimes(1);
    expect(registry.isPending(digest)).toBe(false);
  });
});
