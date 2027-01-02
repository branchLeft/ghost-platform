import { describe, expect, it } from 'vitest';
import {
  checkLogo,
  LogoRefusedError,
  UNCHECKED_LOGO_VERDICTS,
} from '../src/frontdoor/logoCheck.js';

const logo = new Uint8Array([1, 2, 3, 4]);

describe('the picture switch on the trial form logo', () => {
  it("lets an approved person's logo through unchecked while the switch is off", async () => {
    const hash = await checkLogo(logo, { verdicts: UNCHECKED_LOGO_VERDICTS });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('still checks a logo while the switch is on: no safety client refuses it', async () => {
    await expect(
      checkLogo(logo, { verdicts: { getVerdict: () => Promise.resolve(undefined) } })
    ).rejects.toBeInstanceOf(LogoRefusedError);
  });
});
