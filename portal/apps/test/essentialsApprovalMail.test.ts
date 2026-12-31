import { describe, expect, it, afterEach } from 'vitest';
import type { OwnerMailer, OwnerMail } from '../src/lifecycle/ownerMailer.js';
import { createApprovalMailSender } from '../src/console/approvalMail.js';
import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { requestId, signupAddressFor, startRig, TENANT_TWO, type Rig } from './ownerRequestsRig.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('an Essentials approval mails the customer once', () => {
  it('sends one mail to the verified sign-up address when the owner approves a pending request', async () => {
    const sent: string[] = [];
    rig = await startRig({
      approvalMail: async (to) => {
        sent.push(to);
      },
    });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const [pending] = rig.mock.store.listRequests('pending');
    const demo = pending?.demo_id ?? '';
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests');
    expect(sent).toEqual([signupAddressFor(demo)]);
  });

  it('sends nothing when the owner presses approve again on an approved request', async () => {
    const sent: string[] = [];
    rig = await startRig({
      approvalMail: async (to) => {
        sent.push(to);
      },
    });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(sent).toHaveLength(1);
  });
});

describe('the approval mail sender', () => {
  it('sends the placeholder words to the one address and logs a failed send by name only', async () => {
    const mails: OwnerMail[] = [];
    const lines: string[] = [];
    const ok: OwnerMailer = {
      send: async (mail) => {
        mails.push(mail);
      },
    };
    await createApprovalMailSender({ mailer: ok, log: (l) => lines.push(l) })(
      'reader@example.test'
    );
    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toBe('reader@example.test');
    expect(mails[0]?.subject).toBe('ESSENTIALS_APPROVED_SUBJECT');
    expect(lines).toEqual([]);

    const failing: OwnerMailer = {
      send: async () => {
        throw new TypeError('reader@example.test refused');
      },
    };
    const failLines: string[] = [];
    await expect(
      createApprovalMailSender({ mailer: failing, log: (l) => failLines.push(l) })(
        'reader@example.test'
      )
    ).resolves.toBeUndefined();
    expect(failLines).toEqual(['{"event":"essentials_approval_mail_failed","error":"TypeError"}']);
    expect(failLines.join('')).not.toContain('reader@example.test');
  });
});
