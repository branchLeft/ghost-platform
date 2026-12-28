import { describe, expect, it } from 'vitest';
import { DemoEndHeldError } from 'ghost-platform-portal-data/prospect';
import { handleEnd } from '../src/frontdoor/endRoute.js';

// The approved words, one string each, so a change to either is a change to this test too.
const HEADING = "Your trial can't end yet.";
const BODY =
  "You've asked to move to Essentials, so we're keeping your trial site while we look at your request. Changed your mind? Write to us from the Support page in your portal.";

const end = (requestEnd: () => Promise<{ demoId: string }>) =>
  handleEnd(
    { method: 'POST', verifiedAddress: 'prospect@example.test' },
    { ports: { requestEnd } }
  );

describe('ending a trial that is kept for a request to move to the paid plan', () => {
  it('answers 409 with the approved words, and does not say that the trial is ending', async () => {
    const reply = await end(() => Promise.reject(new DemoEndHeldError()));
    expect(reply).toEqual({ status: 409, body: `<h1>${HEADING}</h1><p>${BODY}</p>` });
  });

  it('says none of it when the trial does end', async () => {
    const reply = await end(() => Promise.resolve({ demoId: 'demo-id' }));
    expect(reply.status).toBe(200);
    expect(reply.body).not.toContain(HEADING);
  });
});
