import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { DescriptorTargetStore } from '../../src/descriptorTargets.js';
import { createLogger } from '../../src/log.js';

let server: Server | undefined;

function listen(app: ReturnType<typeof createApp>): Promise<string> {
  return new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server!.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
    server.on('error', reject);
  });
}

afterEach(async () => {
  if (server) {
    await new Promise((r) => server!.close(r));
    server = undefined;
  }
});

describe('createApp', () => {
  it('healthz reports the current target count and staleness', async () => {
    const store = new DescriptorTargetStore({
      descriptorDir: '/does/not/exist',
      shimScheme: 'http',
      shimPort: 8080,
      maxStalenessMs: 60_000,
      log: createLogger(() => {}),
    });
    const baseUrl = await listen(createApp(store));
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', targetCount: 0, descriptorStale: true });
  });

  it('healthz gives the account cap as numbers: reached, since when in epoch seconds, and messages sent above it', async () => {
    const store = new DescriptorTargetStore({
      descriptorDir: '/does/not/exist',
      shimScheme: 'http',
      shimPort: 8080,
      maxStalenessMs: 60_000,
      log: createLogger(() => {}),
    });
    const baseUrl = await listen(
      createApp(store, undefined, () => ({
        reached: true,
        sinceMs: 1_700_000_123_456,
        sentAboveCap: 4,
      }))
    );
    const body = (await (await fetch(`${baseUrl}/healthz`)).json()) as Record<string, unknown>;
    expect(body.sweegoAccountCap).toEqual({
      reached: true,
      sinceEpochSeconds: 1_700_000_123,
      sentAboveCap: 4,
    });
  });

  it('healthz says since is null and omits nothing when the cap is not reached', async () => {
    const store = new DescriptorTargetStore({
      descriptorDir: '/does/not/exist',
      shimScheme: 'http',
      shimPort: 8080,
      maxStalenessMs: 60_000,
      log: createLogger(() => {}),
    });
    const baseUrl = await listen(
      createApp(store, undefined, () => ({ reached: false, sinceMs: undefined, sentAboveCap: 0 }))
    );
    const body = (await (await fetch(`${baseUrl}/healthz`)).json()) as Record<string, unknown>;
    expect(body.sweegoAccountCap).toEqual({
      reached: false,
      sinceEpochSeconds: null,
      sentAboveCap: 0,
    });
  });
});
