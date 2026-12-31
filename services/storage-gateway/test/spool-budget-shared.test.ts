import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { BUCKET, MIB, call, nextFolder, startRig } from './support/gateway-rig.js';

// The spool budget is one for the whole process, and each tenant holds at
// most its share of it (2 GiB). A tenant that stalls with its whole share
// reserved does not stop another tenant's upload, and its own next upload waits.

const TWO_GIB = 2048 * MIB;
const FIVE_MIB = 5 * MIB;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the spool budget is shared, and each tenant holds at most its share', () => {
  it('lets another tenant upload while a stalled tenant holds its share, and makes that tenant wait', async () => {
    const rig = await startRig();
    try {
      const a = await rig.mint(nextFolder(), 4096);
      const b = await rig.mint(nextFolder(), 4096);

      // A declares its whole share, sends 5 MiB, and stalls.
      const stalled = await rig.sign(a, {
        method: 'PUT',
        path: `/${BUCKET}/${a.folder}/stalled.bin`,
        body: 'a'.repeat(FIVE_MIB),
        headers: { 'content-length': String(TWO_GIB) },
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

      // A's next upload is at its share, so it waits.
      const aNextSigned = await rig.sign(a, {
        method: 'PUT',
        path: `/${BUCKET}/${a.folder}/next.bin`,
        body: 'c'.repeat(FIVE_MIB),
      });
      let aNextDone = false;
      const aNext = call(
        rig.port,
        aNextSigned.method,
        aNextSigned.target,
        aNextSigned.headers,
        aNextSigned.body
      ).then((r) => {
        aNextDone = true;
        return r;
      });
      await pause(300);
      expect(aNextDone).toBe(false);

      // B's 5 MiB upload goes through while A is stalled.
      const bSigned = await rig.sign(b, {
        method: 'PUT',
        path: `/${BUCKET}/${b.folder}/mine.bin`,
        body: 'b'.repeat(FIVE_MIB),
      });
      const bAnswer = await call(
        rig.port,
        bSigned.method,
        bSigned.target,
        bSigned.headers,
        bSigned.body
      );
      expect(bAnswer.status).toBe(200);
      expect(aNextDone).toBe(false);

      // A goes away: its reservation is given back and A's next upload goes through.
      req.destroy();
      const answer = await aNext;
      expect(answer.status).toBe(200);
    } finally {
      await rig.stop();
    }
  }, 30_000);

  it('makes a third tenant wait while two stalled tenants fill the 4 GiB budget, then lets it through', async () => {
    const rig = await startRig();
    try {
      const a = await rig.mint(nextFolder(), 4096);
      const b = await rig.mint(nextFolder(), 4096);
      const c = await rig.mint(nextFolder(), 4096);

      // A and B each declare their share and stall, so the process-wide budget is full.
      const stall = async (tenant: typeof a, name: string) => {
        const signed = await rig.sign(tenant, {
          method: 'PUT',
          path: `/${BUCKET}/${tenant.folder}/${name}`,
          body: 'a'.repeat(FIVE_MIB),
          headers: { 'content-length': String(TWO_GIB) },
        });
        const req = httpRequest({
          host: '127.0.0.1',
          port: rig.port,
          method: signed.method,
          path: signed.target,
          headers: signed.headers,
          agent: false,
        });
        req.on('error', () => undefined);
        req.write(signed.body);
        return req;
      };
      const stalledA = await stall(a, 'stalled-a.bin');
      const stalledB = await stall(b, 'stalled-b.bin');
      await pause(300);

      // C's upload has no room in the budget, so it waits.
      const cSigned = await rig.sign(c, {
        method: 'PUT',
        path: `/${BUCKET}/${c.folder}/mine.bin`,
        body: 'c'.repeat(FIVE_MIB),
      });
      let cDone = false;
      const cAnswer = call(
        rig.port,
        cSigned.method,
        cSigned.target,
        cSigned.headers,
        cSigned.body
      ).then((r) => {
        cDone = true;
        return r;
      });
      await pause(300);
      expect(cDone).toBe(false);

      // A goes away: its share is given back, and C's upload goes through.
      stalledA.destroy();
      const answer = await cAnswer;
      expect(answer.status).toBe(200);
      stalledB.destroy();
    } finally {
      await rig.stop();
    }
  }, 30_000);
});
