import { afterEach, describe, expect, it } from 'vitest';
import { startRig, type Rig } from '../support/gateway-rig.js';

const NO_ERASURE_LINE = 'no erasure caller is configured';

describe('starting with no erasure caller', () => {
  let rig: Rig | undefined;
  afterEach(async () => {
    await rig?.stop();
    rig = undefined;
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
});
