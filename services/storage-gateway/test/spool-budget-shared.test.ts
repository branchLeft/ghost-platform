import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { BUCKET, MIB, call, nextFolder, startRig } from './support/gateway-rig.js';

// The spool budget is one for the whole process. A tenant that declares a
// 4 GiB body and stalls holds the whole budget, so another tenant's upload
// waits for room, and goes through once the stalled body is gone.

const FOUR_GIB = 4096 * MIB;
const FIVE_MIB = 5 * MIB;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the spool budget is shared by every upload in the process', () => {
  it('makes a second tenant wait while a stalled 4 GiB reservation holds the budget', async () => {
    const rig = await startRig();
    try {
      const a = await rig.mint(nextFolder(), 4096);
      const b = await rig.mint(nextFolder(), 4096);

      // A declares 4 GiB, sends 5 MiB, and stalls: its reservation is the whole budget.
      const stalled = await rig.sign(a, {
        method: 'PUT',
        path: `/${BUCKET}/${a.folder}/stalled.bin`,
        body: 'a'.repeat(FIVE_MIB),
        headers: { 'content-length': String(FOUR_GIB) },
      });
      const req = httpRequest({
        host: '127.0.0.1',
        port: rig.port,
        method: stalled.method,
        path: stalled.target,
        headers: stalled.headers,
        agent: false,
      });
      req.on('error', () => undefined);
      req.write(stalled.body);
      await pause(300);

      // B's 5 MiB upload must wait for room, not go through at once.
      const bSigned = await rig.sign(b, {
        method: 'PUT',
        path: `/${BUCKET}/${b.folder}/mine.bin`,
        body: 'b'.repeat(FIVE_MIB),
      });
      let bDone = false;
      const bAnswer = call(
        rig.port,
        bSigned.method,
        bSigned.target,
        bSigned.headers,
        bSigned.body
      ).then((r) => {
        bDone = true;
        return r;
      });
      await pause(500);
      expect(bDone).toBe(false);

      // A goes away: its reservation is given back and B's upload goes through.
      req.destroy();
      const answer = await bAnswer;
      expect(answer.status).toBe(200);
    } finally {
      await rig.stop();
    }
  }, 30_000);
});
