import { describe, expect, it } from 'vitest';
import { readEssentialsChoices } from '../src/tenant/essentialsChoices.js';
import { PromotionError } from '../src/tenant/promotionError.js';
import {
  renderEssentialsForm,
  renderEssentialsOtherRequestOpen,
  renderEssentialsSent,
  renderEssentialsUnavailable,
  renderNotForThisTenant,
} from '../src/tenant/promotionPages.js';
import { currentConsentWording } from '../src/tenant/consentWording.js';

describe('the Essentials choices', () => {
  it('reads a period and a mail choice that are both given', () => {
    const form = new URLSearchParams({ period: 'yearly', mail: 'sweego' });
    expect(readEssentialsChoices(form)).toEqual({ period: 'yearly', mail: 'sweego' });
  });

  it('refuses a request with no period', () => {
    const form = new URLSearchParams({ mail: 'ours' });
    expect(() => readEssentialsChoices(form)).toThrow(PromotionError);
  });

  it('refuses a request with no mail choice', () => {
    const form = new URLSearchParams({ period: 'monthly' });
    expect(() => readEssentialsChoices(form)).toThrow(PromotionError);
  });

  it('refuses an unknown value for either choice', () => {
    expect(() =>
      readEssentialsChoices(new URLSearchParams({ period: 'weekly', mail: 'ours' }))
    ).toThrow(PromotionError);
    expect(() =>
      readEssentialsChoices(new URLSearchParams({ period: 'monthly', mail: 'gmail' }))
    ).toThrow(PromotionError);
  });

  it('the form offers both periods and all three mail choices as radio buttons', () => {
    const html = renderEssentialsForm(currentConsentWording());
    for (const value of ['monthly', 'yearly']) {
      expect(html).toContain(`name="period" value="${value}"`);
    }
    for (const value of ['ours', 'sweego', 'mailgun']) {
      expect(html).toContain(`name="mail" value="${value}"`);
    }
  });

  it('the consent box is required, so an unticked form is caught on the page, not at the server', () => {
    const html = renderEssentialsForm(currentConsentWording());
    const box = html.match(/<input[^>]*name="consent"[^>]*>/);
    expect(box).not.toBeNull();
    expect(box?.[0]).toMatch(/\srequired[\s>]/);
  });

  it('the visible words beside the choices are the approved words, not the enum values', () => {
    const html = renderEssentialsForm(currentConsentWording());
    for (const label of [
      '£15 a month',
      '£150 a year, £30 less per year',
      'Our mail server',
      'Sweego',
      'Your own Mailgun',
    ]) {
      expect(html).toContain(`> ${label}</label>`);
    }
    expect(html).not.toMatch(/> (monthly|yearly|ours|sweego|mailgun)<\/label>/);
  });

  it('the rendered pages carry the approved strings and none of the placeholder names', () => {
    const html = [
      renderEssentialsForm(currentConsentWording()),
      renderEssentialsSent(),
      renderEssentialsOtherRequestOpen(),
      renderEssentialsUnavailable(),
      renderNotForThisTenant(),
    ].join('');
    const approved = [
      'Move to Essentials.',
      'How would you like to pay?',
      '£15 a month',
      '£150 a year, £30 less per year',
      'How your email is sent',
      'Our mail server',
      'Sweego',
      'Your own Mailgun',
      'Keep my site',
      'Move my trial site to the Essentials plan.',
      'We look at every request ourselves, then email you an invoice to pay by bank transfer.',
      'Your request.',
      'You already have a request open.',
      "Essentials isn't available for this site right now.",
      'This page is for trial sites.',
    ];
    const placeholders = [
      'ESSENTIALS_TITLE',
      'PERIOD_CHOICE_LEGEND',
      'PERIOD_MONTHLY_LABEL',
      'PERIOD_YEARLY_LABEL',
      'MAIL_CHOICE_LEGEND',
      'MAIL_OURS_LABEL',
      'MAIL_SWEEGO_LABEL',
      'MAIL_MAILGUN_LABEL',
      'REQUEST_ESSENTIALS',
      'UPGRADE_CONSENT_SENTENCE',
      'UPGRADE_CONSENT_LINE',
      'ESSENTIALS_REQUEST_PENDING',
      'ANOTHER_REQUEST_ALREADY_OPEN',
      'ESSENTIALS_NOT_AVAILABLE_NOW',
      'NOT_FOR_THIS_TENANT',
    ];
    for (const words of approved) expect(html).toContain(words);
    for (const name of placeholders) expect(html).not.toContain(name);
  });
});
