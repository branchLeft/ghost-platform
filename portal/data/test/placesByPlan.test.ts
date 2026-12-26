import { describe, expect, it } from 'vitest';
import { placesByPlan, type EstateSettings } from '../src/estatePlacement.js';

const estate = (hosts: string[], perHostLimit: number): EstateSettings => ({
  hosts,
  perHostLimit,
  mediaBucket: 'bucket',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  mediaMode: 'gateway',
});

/** A register that counts rows per host and can be approved into, as the database would. */
const register = (initial: Record<string, number>) => {
  const rows: Record<string, number> = { ...initial };
  return {
    occupiedOn: async (host: string): Promise<number> => {
      const count = rows[host];
      if (count === undefined) throw new Error('no such host');
      return count;
    },
    approveOne: (host: string): void => {
      rows[host] = (rows[host] ?? 0) + 1;
    },
  };
};

describe('placesByPlan', () => {
  it('shows the same free count under each paid plan, from the register', async () => {
    const reg = register({ 'a.example': 9, 'b.example': 9 });
    const settings = estate(['a.example', 'b.example'], 10);
    const reading = await placesByPlan(settings, reg.occupiedOn);
    expect(reading.essentials).toEqual({ kind: 'figure', free: 2, total: 20 });
    expect(reading.professional).toEqual({ kind: 'figure', free: 2, total: 20 });
  });

  it('reads 2 then 1 after one approval on a test estate', async () => {
    const reg = register({ 'a.example': 8 });
    const settings = estate(['a.example'], 10);
    expect((await placesByPlan(settings, reg.occupiedOn)).essentials).toEqual({
      kind: 'figure',
      free: 2,
      total: 10,
    });
    reg.approveOne('a.example');
    expect((await placesByPlan(settings, reg.occupiedOn)).essentials).toEqual({
      kind: 'figure',
      free: 1,
      total: 10,
    });
  });

  it('shows no number at all when a host count cannot be read', async () => {
    const reading = await placesByPlan(
      estate(['a.example', 'missing.example'], 10),
      async (host) => {
        if (host === 'missing.example') throw new Error('unreachable');
        return 1;
      }
    );
    expect(reading.essentials).toEqual({ kind: 'unreadable' });
    expect(reading.professional).toEqual({ kind: 'unreadable' });
  });
});
