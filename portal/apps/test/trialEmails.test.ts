import { describe, expect, it } from 'vitest';
import { createOwnerMailer, type OwnerMailerOptions } from '../src/lifecycle/ownerMailer.js';
import {
  trialReadyEmail,
  trialEndedEmail,
  trialReminderEmail,
  TrialEmailError,
  type TrialEmail,
} from '../src/lifecycle/trialEmails.js';
import { FAKE_RECIPIENT, FAKE_SENDER } from './supportHarness.js';
import { harnessOptions, mailerOptions, newCertificate } from './supportSmtpScenarios.js';
import { startSmtpHarness } from './supportSmtpServer.js';

const cert = newCertificate();
const PASSPHRASE = 'amber-lantern-harbour-seven';
const SITE = 'https://newsroom.trypublicpress.co.uk';
const PORTAL = 'https://portal.publicpress.co.uk';
const TRIAL_PAGE = 'https://publicpress.co.uk/trial';
const WINTER_END = new Date('2026-12-29T12:00:00Z');
const SUMMER_END = new Date('2026-07-02T23:30:00Z'); // 00:30 on 3 July in London

const READY_TEXT = [
  'Your trial site is ready. It sits behind a passphrase, so only the people you give it to can see it.',
  '',
  `Address: ${SITE}`,
  `Passphrase: ${PASSPHRASE}`,
  `Start writing: ${SITE}/ghost`,
  'Yours until: Tuesday 29 December 2026',
  '',
  'After that date the site is deleted.',
  `Manage your trial \u2192 ${TRIAL_PAGE}`,
  '',
  'PublicPress, operated by BRANCHLEFT LTD',
].join('\n');

const REMINDER_TEXT =
  'Your PublicPress trial site is about to end. You can extend it once yourself from your trial page. To keep it after that, email us at contact@branchleft.co.uk.';

function ready(overrides: Partial<Parameters<typeof trialReadyEmail>[0]> = {}): TrialEmail {
  return trialReadyEmail({
    siteUrl: SITE,
    passphrase: PASSPHRASE,
    endsAt: WINTER_END,
    trialPageUrl: TRIAL_PAGE,
    ...overrides,
  });
}

function reminder(overrides: Partial<Parameters<typeof trialReminderEmail>[0]> = {}): TrialEmail {
  return trialReminderEmail({
    siteUrl: SITE,
    endsAt: WINTER_END,
    portalUrl: PORTAL,
    totalDays: 7,
    ...overrides,
  });
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? '');
}

function imageSources(html: string): string[] {
  return [...html.matchAll(/<img[^>]*\ssrc="([^"]*)"/g)].map((m) => m[1] ?? '');
}

describe('the trial emails carry the approved words', () => {
  it('the ready email has the subject and the exact plain text', () => {
    const email = ready();
    expect(email.subject).toBe('Your trial site is ready');
    expect(email.text).toBe(READY_TEXT);
  });

  it('the ready email links the trial page with the approved words and a real arrow', () => {
    const email = ready();
    expect(email.text).toContain(`Manage your trial \u2192 ${TRIAL_PAGE}`);
    expect(email.html).toContain('>Manage your trial \u2192</a>');
    expect(email.text).not.toContain('TRIAL_PAGE_LINK_TEXT');
    expect(email.html).not.toContain('TRIAL_PAGE_LINK_TEXT');
    expect(email.text).not.toContain('->');
  });

  it('the reminder has the subject and the exact plain text', () => {
    const email = reminder();
    expect(email.subject).toBe('Your trial is ending soon');
    expect(email.text).toBe(REMINDER_TEXT);
  });

  it('writes the date with no comma, in London time, in winter and in British Summer Time', () => {
    expect(ready({ endsAt: WINTER_END }).text).toContain('Yours until: Tuesday 29 December 2026');
    const summer = reminder({ endsAt: SUMMER_END });
    expect(summer.html).toContain('Friday 3 July 2026');
    expect(summer.html).not.toMatch(/\d{4},|,\s*\d{1,2} /);
  });
});

describe('the trial email links and pictures', () => {
  it('the ready email links the trial page, not the portal', () => {
    const links = hrefs(ready().html);
    expect(links).toContain(TRIAL_PAGE);
    expect(links).not.toContain(PORTAL);
    expect(ready().text).not.toContain(PORTAL);
  });

  it('every href is the site, the editor at /ghost, the trial page or the portal', () => {
    const allowed = new Set([SITE, `${SITE}/ghost`, TRIAL_PAGE, PORTAL]);
    for (const email of [ready(), reminder()]) {
      const links = hrefs(email.html);
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) expect(allowed.has(link)).toBe(true);
    }
    expect(hrefs(ready().html)).toContain(`${SITE}/ghost`);
  });

  it('no image is fetched from a remote address; the picture is the inline content id', () => {
    for (const email of [ready(), reminder()]) {
      const sources = imageSources(email.html);
      expect(sources).toEqual(['cid:publicpress-wordmark']);
      expect(email.html).not.toMatch(/src="https?:/i);
      expect(email.html).not.toMatch(/<script/i);
      expect(email.html).not.toMatch(/url\(\s*['"]?https?:/i);
    }
  });

  it('the inline picture is a PNG under the content id the HTML names', () => {
    const [picture] = ready().attachments;
    expect(picture?.contentId).toBe('publicpress-wordmark');
    expect(picture?.contentType).toBe('image/png');
    expect(picture?.content.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('the reminder draws one block per day, with the last two empty', () => {
    const html = reminder({ totalDays: 9 }).html;
    const table = html.slice(
      html.indexOf('aria-hidden="true"'),
      html.indexOf('</table>', html.indexOf('aria-hidden="true"'))
    );
    const colours = [...table.matchAll(/background:(#[0-9a-f]{6})/gi)].map((m) =>
      m[1]?.toLowerCase()
    );
    expect(colours).toHaveLength(9);
    expect(colours.slice(-2)).toEqual(['#ffffff', '#ffffff']);
    expect(colours.slice(0, 7).every((c) => c === '#3255a4')).toBe(true);
  });
});

describe('the trial emails escape what they show and keep the passphrase where it belongs', () => {
  const TRICKY_PASSPHRASE = 'a<b&"c';
  const TRICKY_SITE = 'https://example.org/<x>"&';

  it('escapes a passphrase holding <, " and & in the HTML', () => {
    const email = ready({ passphrase: TRICKY_PASSPHRASE });
    expect(email.html).toContain('a&lt;b&amp;&quot;c');
    expect(email.html).not.toContain(TRICKY_PASSPHRASE);
    expect(email.subject).not.toContain(TRICKY_PASSPHRASE);
  });

  it('escapes a site address holding <, " and & in the HTML', () => {
    const email = ready({ siteUrl: TRICKY_SITE });
    expect(email.html).toContain('&lt;x&gt;&quot;&amp;');
    expect(email.html).not.toContain('<x>"&');
    expect(hrefs(email.html)).not.toContain(TRICKY_SITE);
  });

  it('the reminder never holds a passphrase', () => {
    const email = reminder();
    expect(email.text).not.toMatch(/passphrase/i);
    expect(email.html).not.toMatch(/passphrase/i);
    expect(email.subject).not.toMatch(/passphrase/i);
  });

  it('refuses a site or portal address that is not https, without echoing it', () => {
    for (const bad of ['http://example.org', 'javascript:alert(1)', 'not a url']) {
      let caught: unknown;
      try {
        ready({ siteUrl: bad });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TrialEmailError);
      expect((caught as Error).message).not.toContain(PASSPHRASE);
    }
    expect(() => reminder({ portalUrl: 'http://portal.example.org' })).toThrow(TrialEmailError);
  });
});

describe('the trial emails go out through the owner mailer', () => {
  it('a message with a text part, an HTML part and the inline picture is delivered', async () => {
    const email = ready();
    const server = await startSmtpHarness(harnessOptions(cert));
    const options: OwnerMailerOptions = {
      ...mailerOptions(server.port, cert),
      sender: FAKE_SENDER,
    };
    try {
      await createOwnerMailer(options).send({
        to: FAKE_RECIPIENT,
        subject: email.subject,
        text: email.text,
        html: email.html,
        attachments: email.attachments,
      });
    } finally {
      await server.close();
    }
    expect(server.delivered).toHaveLength(1);
    const raw = server.delivered[0]?.raw ?? '';
    expect(raw).toContain('multipart/');
    expect(raw).toContain('text/plain');
    expect(raw).toContain('text/html');
    expect(raw).toMatch(/content-id: <publicpress-wordmark>/i);
    // The arrow travels as UTF-8 (E2 86 92) in quoted-printable, in both parts.
    expect(raw.match(/Manage your trial =E2=86=92/g)).toHaveLength(2);
    expect(raw).toContain('image/png');
  });
});

describe('the ended email carries the approved words', () => {
  const ENDED_TEXT = [
    'Your trial has ended.',
    '',
    'Thank you for trying PublicPress. Your trial site is being deleted.',
    'If you would like a paid site, we would love to hear from you: contact@branchleft.co.uk',
    '',
    'PublicPress, operated by BRANCHLEFT LTD',
  ].join('\n');

  it('has the subject and the exact plain text, with the address as the contact line', () => {
    const email = trialEndedEmail();
    expect(email.subject).toBe('Your trial site has ended');
    expect(email.text).toBe(ENDED_TEXT);
  });

  it('makes the address a mailto link whose text is the address', () => {
    const email = trialEndedEmail();
    expect(hrefs(email.html)).toContain('mailto:contact@branchleft.co.uk');
    expect(email.html).toContain('>contact@branchleft.co.uk</a>');
  });

  it('never mentions the admin console', () => {
    const email = trialEndedEmail();
    expect(`${email.text}${email.html}`.toLowerCase()).not.toContain('admin');
  });
});
