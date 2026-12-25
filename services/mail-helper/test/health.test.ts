import { describe, expect, it } from 'vitest';
import { newCounters } from '../src/smtp.js';
import { createHealthServer } from '../src/health.js';

describe('/healthz', () => {
  it('answers 200 with counts only', async () => {
    const counters = newCounters();
    counters.forwarded = 2;
    const server = createHealthServer(counters);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; counts: Record<string, number> };
      expect(body.status).toBe('ok');
      expect(body.counts.forwarded).toBe(2);
      expect(Object.keys(body.counts).sort()).toEqual(Object.keys(newCounters()).sort());
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
