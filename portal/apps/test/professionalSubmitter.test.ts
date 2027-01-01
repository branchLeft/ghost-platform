import { describe, expect, it } from 'vitest';
import { bindTenant } from 'ghost-platform-portal-data/tenant';
import { EnquirySubmitter, type EnquiryRecorder } from '../src/tenant/professionalRoutes.js';
import { SupportLimiter } from '../src/tenant/supportLimiter.js';
import type { TicketRecorder } from '../src/tenant/ticketRecorder.js';
import { SupportTicketError } from '../src/tenant/supportTicketError.js';
import { FAKE_CONTACT, FAKE_RECIPIENT, FAKE_SENDER, RecordingMailer } from './supportHarness.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

class CountingRecorder implements EnquiryRecorder {
  counted = 0;

  async recordProfessionalEnquiry(): Promise<void> {
    this.counted += 1;
  }
}

class HoldingRecorder implements TicketRecorder {
  readonly held: unknown[] = [];
  readonly holds: boolean;

  constructor(holds = true) {
    this.holds = holds;
  }

  async record(_tenantId: string, _kind: string, text: unknown): Promise<boolean> {
    if (this.holds) this.held.push(text);
    return this.holds;
  }
}

function submitterWith(
  mailer: RecordingMailer,
  enquiries: CountingRecorder,
  holder: HoldingRecorder,
  errors: string[]
): EnquirySubmitter {
  return new EnquirySubmitter({
    reader: { ownKind: async () => 'DEMO' },
    mailer,
    recipient: FAKE_RECIPIENT,
    sender: FAKE_SENDER,
    limiter: new SupportLimiter(() => 0),
    enquiries,
    onError: (line) => errors.push(line),
    recorder: holder,
  });
}

const form = (): URLSearchParams =>
  new URLSearchParams({ contact: FAKE_CONTACT, message: 'MESSAGE_TEXT' });

describe('the Professional enquiry submitter', () => {
  it('counts and holds the enquiry, then sends the sent page', async () => {
    const mailer = new RecordingMailer();
    const enquiries = new CountingRecorder();
    const holder = new HoldingRecorder();
    const errors: string[] = [];
    const path = await submitterWith(mailer, enquiries, holder, errors).submit(
      bindTenant(TENANT),
      form()
    );
    expect(path).toBe('/professional/sent');
    expect(mailer.sent).toHaveLength(1);
    expect(enquiries.counted).toBe(1);
    expect(holder.held).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('keeps the enquiry when the mailer fails, and shows the failed page with a way back', async () => {
    const mailer = new RecordingMailer();
    mailer.failure = new Error('SECRET_SMTP_TEXT');
    const enquiries = new CountingRecorder();
    const holder = new HoldingRecorder();
    const errors: string[] = [];
    const path = await submitterWith(mailer, enquiries, holder, errors).submit(
      bindTenant(TENANT),
      form()
    );
    expect(path).toBe('/professional/failed');
    expect(mailer.sent).toHaveLength(0);
    expect(enquiries.counted).toBe(1);
    expect(holder.held).toHaveLength(1);
    expect(errors.join('\n')).toContain('professional_enquiry_not_sent');
    expect(errors.join('\n')).not.toContain('SECRET_SMTP_TEXT');
  });

  it('refuses, as before, when the mailer fails and no ticket was held', async () => {
    const mailer = new RecordingMailer();
    mailer.failure = new Error('SECRET_SMTP_TEXT');
    const enquiries = new CountingRecorder();
    const holder = new HoldingRecorder(false);
    const errors: string[] = [];
    const attempt = submitterWith(mailer, enquiries, holder, errors).submit(
      bindTenant(TENANT),
      form()
    );
    await expect(attempt).rejects.toBeInstanceOf(SupportTicketError);
    await expect(attempt).rejects.toMatchObject({ reason: 'SEND_FAILED' });
    expect(holder.held).toHaveLength(0);
    expect(errors.join('\n')).toContain('professional_enquiry_not_sent');
    expect(errors.join('\n')).not.toContain('SECRET_SMTP_TEXT');
  });
});
