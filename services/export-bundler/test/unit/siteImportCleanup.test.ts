import { describe, expect, it } from 'vitest';
import { finishRun } from '../../src/siteImportCleanup.js';

describe('finishRun', () => {
  it('removes the bundle, then closes the database', async () => {
    const order: string[] = [];
    await finishRun(
      async () => {
        order.push('remove');
      },
      async () => {
        order.push('close');
      }
    );
    expect(order).toEqual(['remove', 'close']);
  });

  it('closes the database even when the bundle cannot be removed, and still fails the run', async () => {
    let closed = false;
    await expect(
      finishRun(
        () => Promise.reject(new Error('EPERM')),
        async () => {
          closed = true;
        }
      )
    ).rejects.toThrow('EPERM');
    expect(closed).toBe(true);
  });
});
