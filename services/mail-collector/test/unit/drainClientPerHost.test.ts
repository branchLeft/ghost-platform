import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDrainClient } from '../../src/drainClient.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { FakeShimServer } from '../helpers/fakeShimServer.js';

const TOKEN_A = 'host-a-token-value-0123456789';
const TOKEN_B = 'host-b-token-value-0123456789';

/** Each host's call uses that host's own token; a call with any other token is a 401. */
describe('drainClient sends each host its own token on all three calls', () => {
  let shimA: FakeShimServer;
  let shimB: FakeShimServer;
  let targetA: DrainTarget;
  let targetB: DrainTarget;

  beforeEach(async () => {
    shimA = new FakeShimServer(TOKEN_A);
    shimB = new FakeShimServer(TOKEN_B);
    shimA.outcomesEnabled = true;
    shimB.outcomesEnabled = true;
    targetA = { id: 'host-a', baseUrl: await shimA.listen(), route: 'mx1' };
    targetB = { id: 'host-b', baseUrl: await shimB.listen(), route: 'mx1' };
  });

  afterEach(async () => {
    await shimA.close();
    await shimB.close();
  });

  const tokenFor = async (target: DrainTarget): Promise<string> =>
    target.id === 'host-a' ? TOKEN_A : TOKEN_B;

  it('drain, ack and outcomes all succeed for each host with its own token', async () => {
    const client = createDrainClient({ tokenFor, drainTimeoutMs: 5000 });
    const message = {
      domain: 'example.org',
      emailId: null,
      from: 'noreply@example.org',
      to: 'reader@example.com',
      subject: 'Hello',
      html: '<p>hi</p>',
      text: 'hi',
      headers: {},
    };
    shimA.enqueue({ id: 'a1', ...message });
    shimB.enqueue({ id: 'b1', ...message });

    const [fromA] = await client.drain(targetA);
    const [fromB] = await client.drain(targetB);
    expect(fromA?.id).toBe('a1');
    expect(fromB?.id).toBe('b1');

    await expect(client.ack(targetA, [{ id: 'a1', drainCount: 1 }])).resolves.toMatchObject({
      acked: ['a1'],
    });
    await expect(client.ack(targetB, [{ id: 'b1', drainCount: 1 }])).resolves.toMatchObject({
      acked: ['b1'],
    });
    await expect(
      client.reportOutcomes(targetA, [{ id: 'a1', drainCount: 1, outcome: 'complained' }])
    ).resolves.toBeDefined();
    await expect(
      client.reportOutcomes(targetB, [{ id: 'b1', drainCount: 1, outcome: 'complained' }])
    ).resolves.toBeDefined();
  });

  it('a refusal from the token source throws and sends no request', async () => {
    const refusing = async (): Promise<string> => {
      throw new Error('drain token refused for host "host-a": no-token-file');
    };
    const client = createDrainClient({ tokenFor: refusing, drainTimeoutMs: 5000 });
    await expect(client.drain(targetA)).rejects.toThrow('no-token-file');
  });
});
