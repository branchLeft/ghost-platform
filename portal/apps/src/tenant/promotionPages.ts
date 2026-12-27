import { MAIL_CHOICES, PERIODS, type MailChoice, type Period } from './essentialsChoices.js';
import { escapeHtml } from '../shell/html.js';

/**
 * The words a customer reads beside each radio button. The posted values stay
 * the internal enum values; only the visible words are placeholders until the
 * owner approves them.
 */
const PERIOD_LABEL: Record<Period, string> = {
  monthly: '£15 a month',
  yearly: '£150 a year, £30 less per year',
};
const MAIL_LABEL: Record<MailChoice, string> = {
  ours: 'Our mail server',
  sweego: 'Sweego',
  mailgun: 'Your own Mailgun',
};
import type { ConsentWording } from './consentWording.js';
import { MAX_CONTACT_LENGTH, MAX_MESSAGE_CHARACTERS } from './supportValidation.js';

/** Where each screen of the promotion journey is served and where it posts. */
export const ESSENTIALS_PATH = '/essentials';
export const ESSENTIALS_SEND_PATH = '/essentials/request';
export const ESSENTIALS_SENT_PATH = '/essentials/sent';
export const ESSENTIALS_OPEN_PATH = '/essentials/open-request';
export const ESSENTIALS_UNAVAILABLE_PATH = '/essentials/unavailable';

export const PROFESSIONAL_PATH = '/professional';
export const PROFESSIONAL_SEND_PATH = '/professional/send';
export const PROFESSIONAL_SENT_PATH = '/professional/sent';
export const PROFESSIONAL_LIMITED_PATH = '/professional/limited';

/**
 * The Essentials request: one box the customer ticks, its words, and one
 * button. The box is not ticked in advance. The tenant is the signed-in
 * session's and the tier is fixed by the route, so there is nothing else to type.
 */
export function renderEssentialsForm(wording: ConsentWording, thirdPartyOffLine = ''): string {
  return (
    '<h1>Move to Essentials.</h1>' +
    thirdPartyOffLine +
    `<form method="post" action="${escapeHtml(ESSENTIALS_SEND_PATH)}">` +
    `<p><label><input type="checkbox" name="consent" value="yes"> ${escapeHtml(wording.sentence)}</label></p>` +
    `<p>${escapeHtml(wording.line)}</p>` +
    '<fieldset><legend>How would you like to pay?</legend>' +
    PERIODS.map(
      (p) =>
        `<label><input type="radio" name="period" value="${p}" required> ${PERIOD_LABEL[p]}</label> `
    ).join('') +
    '</fieldset>' +
    '<fieldset><legend>How your email is sent</legend>' +
    MAIL_CHOICES.map(
      (m) =>
        `<label><input type="radio" name="mail" value="${m}" required> ${MAIL_LABEL[m]}</label> `
    ).join('') +
    '</fieldset>' +
    '<p><button type="submit">Keep my site</button></p></form>'
  );
}

/** Also the answer to asking again while the request is still waiting: nothing new is made. */
export function renderEssentialsSent(): string {
  return '<h1>Your request.</h1>';
}

export function renderEssentialsOtherRequestOpen(): string {
  return '<h1>You already have a request open.</h1>';
}

export function renderEssentialsUnavailable(): string {
  return "<h1>Essentials isn't available for this site right now.</h1>";
}

/** The enquiry: the two things a tenant types and nothing else. */
export function renderProfessionalForm(): string {
  return (
    '<h1>PROFESSIONAL_ENQUIRY_TITLE</h1>' +
    `<form method="post" action="${escapeHtml(PROFESSIONAL_SEND_PATH)}">` +
    '<p><label>CONTACT_ADDRESS ' +
    `<input type="email" name="contact" required maxlength="${MAX_CONTACT_LENGTH}"></label></p>` +
    '<p><label>ENQUIRY_MESSAGE ' +
    `<textarea name="message" required maxlength="${MAX_MESSAGE_CHARACTERS}" rows="8"></textarea></label></p>` +
    '<p><button type="submit">SEND_ENQUIRY</button></p></form>'
  );
}

export function renderProfessionalSent(): string {
  return '<h1>ENQUIRY_SENT</h1>';
}

export function renderProfessionalLimited(): string {
  return '<h1>ENQUIRY_LIMIT_REACHED</h1>';
}

/** What a tenant that is not a demo sees where a form would be. */
export function renderNotForThisTenant(): string {
  return '<h1>This page is for trial sites.</h1>';
}
