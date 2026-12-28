import { describe, expect, it } from 'vitest';
import { floorRefusal, type ImagePushDeps } from '../../src/imagePush.js';

// The image-only key's floor, checked with small numbers and no real disk. The main key is never
// checked (imageKey.test.ts proves that end to end).
function deps(overrides: Partial<ImagePushDeps>): ImagePushDeps {
  return {
    loader: { load: async () => ({ imageId: 'sha256:stub' }) },
    tmpDir: '/spool',
    maxBytes: 10_000,
    nowMs: () => 0,
    log: () => undefined,
    minFreeBytes: 1000,
    storeDir: '/var/lib/docker',
    freeBytes: async () => 1500,
    ...overrides,
  };
}

describe('floorRefusal: the image-only key keeps the floor free (small limits)', () => {
  it('REFUSES by name (507) when the free space after the image would fall under the floor', async () => {
    const res = await floorRefusal(deps({ freeBytes: async () => 1500 }), 600);
    expect(res?.status).toBe(507);
    expect(JSON.stringify(res?.body)).toContain('floor');
  });

  it('ACCEPTS when the free space after the image stays at or above the floor', async () => {
    expect(await floorRefusal(deps({ freeBytes: async () => 1500 }), 400)).toBeNull();
  });

  it('REFUSES when the Docker store, not the spool, is the disk that would fall under the floor', async () => {
    const res = await floorRefusal(
      deps({
        freeBytes: async (dir: string) => (dir === '/var/lib/docker' ? 1500 : 10_000),
      }),
      600
    );
    expect(res?.status).toBe(507);
  });

  it('REFUSES by name (507) when the free space cannot be read, rather than letting the push through', async () => {
    const res = await floorRefusal(
      deps({
        freeBytes: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      }),
      100
    );
    expect(res?.status).toBe(507);
    expect(JSON.stringify(res?.body)).toContain('could not be read');
  });

  it('checks only the spool when no store directory is given', async () => {
    const res = await floorRefusal(deps({ storeDir: undefined, freeBytes: async () => 1500 }), 600);
    expect(res?.status).toBe(507);
  });
});
