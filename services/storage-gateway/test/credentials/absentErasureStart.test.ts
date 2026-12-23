import { afterEach, describe, expect, it } from 'vitest';
import { startRig, type Rig } from '../support/gateway-rig.js';
import { startStateRig, type StateRig } from '../support/state-rig.js';

const NO_ERASURE_LINE = 'no erasure caller is configured';
const REFUSED_LINE = 'admin request refused: erasure caller is absent';
const ADMIN_CALLER_HEADER = 'x-gateway-admin-caller';

/** A request naming the erasure job and nothing else: no signature, no nonce. */
async function askAsErasureJob(port: number): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/credentials/GWFIRST0000000000000000000`, {
    headers: { [ADMIN_CALLER_HEADER]: 'erasure-job' },
  });
  return { status: response.status, body: await response.text() };
}

describe('starting with no erasure caller', () => {
  let rig: Rig | undefined;
  let state: StateRig | undefined;
  afterEach(async () => {
    await rig?.stop();
    await state?.stop();
    rig = undefined;
    state = undefined;
  });

  it('starts with the controller key alone, says so in one line, and counts no refusal yet', async () => {
    rig = await startRig({ erasureCallerAbsent: true });
    expect(rig.lines.filter((line) => line.includes(NO_ERASURE_LINE))).toHaveLength(1);
    expect(rig.gateway.erasureRefusals?.count()).toBe(0);
  });

  it('says nothing about an erasure caller, and counts nothing, when the setting is off', async () => {
    rig = await startRig();
    expect(rig.lines.some((line) => line.includes(NO_ERASURE_LINE))).toBe(false);
    expect(rig.gateway.erasureRefusals).toBeUndefined();
  });

  it('refuses an erasure-job request on the running media gateway: 401, counted once, logged', async () => {
    rig = await startRig({ erasureCallerAbsent: true });
    const adminPort = rig.gateway.adminAddress?.port ?? 0;
    const answer = await askAsErasureJob(adminPort);
    expect(answer.status).toBe(401);
    expect(answer.body).toBe('{"error":"not authorised"}');
    expect(rig.gateway.erasureRefusals?.count()).toBe(1);
    expect(rig.lines.filter((line) => line.includes(REFUSED_LINE))).toHaveLength(1);
  });

  it('refuses an erasure-job request on the running state gateway: 401, counted once, logged', async () => {
    state = await startStateRig({ erasureCallerAbsent: true });
    const answer = await askAsErasureJob(state.adminPort);
    expect(answer.status).toBe(401);
    expect(answer.body).toBe('{"error":"not authorised"}');
    expect(state.gateway.erasureRefusals?.count()).toBe(1);
    expect(state.lines.filter((line) => line.includes(REFUSED_LINE))).toHaveLength(1);
    expect(state.lines.filter((line) => line.includes(NO_ERASURE_LINE))).toHaveLength(1);
  });
});
