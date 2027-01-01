import { describe, expect, it } from 'vitest';
import { handleProvision } from '../src/frontdoor/provisionRoute.js';

const view = { demoId: 'd1', publicationName: 'PUBLICATION_NAME', submittedAt: new Date(0) };

const page = async (mailUntrusted?: true): Promise<string> =>
  (
    await handleProvision(
      { method: 'GET', verifiedAddress: 'prospect@example.com' },
      {
        ports: {
          ownRequest: () =>
            Promise.resolve(mailUntrusted ? { ...view, mailUntrusted } : { ...view }),
        },
      }
    )
  ).body;

describe("the trial page says why an untrusted trial's mail is not sent", () => {
  it('says so for an untrusted trial', async () => {
    expect(await page(true)).toContain(
      'This trial site only emails its owner, so you will not get a sign-up email. This is on purpose, not a fault.'
    );
  });

  it('says nothing for a trusted trial', async () => {
    expect(await page()).not.toContain(
      'This trial site only emails its owner, so you will not get a sign-up email. This is on purpose, not a fault.'
    );
  });
});
