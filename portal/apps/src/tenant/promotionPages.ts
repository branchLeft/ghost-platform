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
export const PROFESSIONAL_FAILED_PATH = '/professional/failed';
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
    `<p><label><input type="checkbox" name="consent" value="yes" required> ${escapeHtml(wording.sentence)}</label></p>` +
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

/** The P mark from the welcome design, on a 1340 square. */
const WELCOME_P =
  'M813.0 511.0Q813.0 590.0 774.0 641.0Q735.0 692.0 668.5 717.0Q602.0 742.0 522.0 742.0H70.0V616.0H126.0V22.0Q126.0 0.0 148.0 0.0H228.5V616.0H278.5V0.0H355.0Q381.0 0.0 381.0 23.0V273.0Q381.0 284.0 392.0 284.0H542.0Q622.0 284.0 682.5 310.0Q743.0 336.0 778.0 386.5Q813.0 437.0 813.0 511.0ZM633.0 514.0Q633.0 465.0 602.0 437.0Q571.0 409.0 518.0 409.0H395.0Q381.0 409.0 381.0 428.0V599.0Q381.0 616.0 400.0 616.0H511.0Q547.0 616.0 575.0 605.0Q603.0 594.0 618.0 571.5Q633.0 549.0 633.0 514.0Z';

function welcomeLogoLayer(id: string, fill: string): string {
  return (
    `<svg id="${id}" viewBox="0 0 1340 1340" aria-hidden="true">` +
    `<path d="${WELCOME_P}" fill="${fill}" transform="translate(244.5,1020) scale(1,-1)"/></svg>`
  );
}

/**
 * Also the answer to asking again while the request is still waiting: nothing new is made.
 * The welcome plays once over the page and then leaves it; the page below keeps the same words.
 */
export function renderEssentialsSent(): string {
  return (
    '<div id="welcome">' +
    '<i id="roll-yellow"></i><i id="roll-pink"></i><i id="roll-blue"></i>' +
    '<div id="welcome-say">' +
    '<div id="welcome-logo">' +
    welcomeLogoLayer('logo-yellow', '#ffe800') +
    welcomeLogoLayer('logo-pink', '#ff48b0') +
    welcomeLogoLayer('logo-paper', '#fafaf7') +
    '</div>' +
    '<p id="welcome-title">Welcome to PublicPress!</p>' +
    '<p id="welcome-line">Your request is with us. We look at every one ourselves, then email you an invoice.</p>' +
    '<a id="welcome-go" href="/site">Back to your site</a>' +
    '</div></div>' +
    '<h1>Your request.</h1>' +
    '<p>Your request is with us. We look at every one ourselves, then email you an invoice.</p>' +
    '<p><a href="/site">Back to your site</a></p>'
  );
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
  return '<h1>ENQUIRY_SENT</h1>' + '<p><a href="/site">Back to your site</a></p>';
}

/** The enquiry was kept but its email did not go: the tenant can go back to the form. */
export function renderProfessionalFailed(): string {
  return (
    '<h1>Your enquiry is saved, but the email did not go.</h1>' +
    '<p>Your enquiry is saved. Sending it again would make a second one.</p>' +
    `<p><a href="${escapeHtml(PROFESSIONAL_PATH)}">Back to the enquiry form</a></p>`
  );
}

export function renderProfessionalLimited(): string {
  return (
    '<h1>ENQUIRY_LIMIT_REACHED</h1>' +
    '<p>You have sent five enquiries in the last hour, so this one was not sent. Please try again later.</p>' +
    '<p><a href="/site">Back to your site</a></p>'
  );
}

/** What a tenant that is not a demo sees where a form would be. */
export function renderNotForThisTenant(): string {
  return '<h1>This page is for trial sites.</h1>';
}
