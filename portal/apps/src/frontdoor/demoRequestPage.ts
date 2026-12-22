import type { CuratedChoice } from 'ghost-platform-portal-data/prospect';
import { escapeHtml } from '../shell/html.js';

/**
 * The demo request form at the front door: structure, parsing and the
 * field names the route reads. Every word a prospect reads is an ALL_CAPS
 * placeholder for the owner's copy. The two onboarding questions are the
 * form's load-bearing content: whether the prospect is new to Ghost, and
 * where they are importing from.
 */

/** The consent wording the form shows and the record keeps, exactly. ALL_CAPS until the owner's copy. */
export const DEMO_CONSENT_WORDING = 'CONSENT_CONTACT_WORDING';
/** The sign-in limitation explainer the form shows and the record keeps, exactly. ALL_CAPS until the owner's copy. */
export const DEMO_EXPLAINER_WORDING = 'SIGN_IN_LIMITATION_EXPLAINER';

/** A logo is one image of at most this many bytes, decoded. */
export const MAX_LOGO_BYTES = 1024 * 1024;

/** The form's field names, one per input. */
export const DEMO_FIELDS = {
  publicationName: 'publicationName',
  description: 'description',
  accentColour: 'accentColour',
  theme: 'theme',
  font: 'font',
  logo: 'logo',
  newToGhost: 'newToGhost',
  importSource: 'importSource',
  outletType: 'outletType',
} as const;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The curated choices the selects offer; the data layer refuses any slug not in them. */
export interface DemoRequestChoices {
  readonly themes: readonly CuratedChoice[];
  readonly fonts: readonly CuratedChoice[];
  readonly outletTypes: readonly CuratedChoice[];
}

/** The answers a posted form carries, with the logo decoded. Absent optional answers are undefined. */
export interface DemoRequestAnswers {
  readonly publicationName: string;
  readonly description?: string | undefined;
  readonly accentColour?: string | undefined;
  readonly theme?: string | undefined;
  readonly font?: string | undefined;
  readonly logo?: Uint8Array | undefined;
  readonly newToGhost: boolean;
  readonly importSource?: string | undefined;
  readonly outletType: string;
}

export type ParsedDemoRequest =
  | { readonly ok: true; readonly answers: DemoRequestAnswers }
  | { readonly ok: false; readonly field: string };

const present = (value: string | undefined): string | undefined =>
  value === undefined || value === '' ? undefined : value;

/**
 * Reads the posted fields into answers, or names the first field that cannot
 * be read. Only the shape of the posting is checked here; the data layer
 * refuses any value the table would refuse, so a value this accepts is never
 * stored unchecked.
 */
export function parseDemoRequestForm(
  fields: Readonly<Record<string, string | undefined>>
): ParsedDemoRequest {
  const publicationName = present(fields[DEMO_FIELDS.publicationName]);
  if (publicationName === undefined) return { ok: false, field: DEMO_FIELDS.publicationName };
  const outletType = present(fields[DEMO_FIELDS.outletType]);
  if (outletType === undefined) return { ok: false, field: DEMO_FIELDS.outletType };
  const answer = fields[DEMO_FIELDS.newToGhost];
  if (answer !== 'yes' && answer !== 'no') return { ok: false, field: DEMO_FIELDS.newToGhost };
  const encoded = present(fields[DEMO_FIELDS.logo]);
  let logo: Uint8Array | undefined;
  if (encoded !== undefined) {
    if (!BASE64.test(encoded)) return { ok: false, field: DEMO_FIELDS.logo };
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES) {
      return { ok: false, field: DEMO_FIELDS.logo };
    }
    logo = new Uint8Array(bytes);
  }
  return {
    ok: true,
    answers: {
      publicationName,
      description: present(fields[DEMO_FIELDS.description]),
      accentColour: present(fields[DEMO_FIELDS.accentColour]),
      theme: present(fields[DEMO_FIELDS.theme]),
      font: present(fields[DEMO_FIELDS.font]),
      logo,
      newToGhost: answer === 'yes',
      importSource: present(fields[DEMO_FIELDS.importSource]),
      outletType,
    },
  };
}

function options(choices: readonly CuratedChoice[]): string {
  return choices
    .map(
      (choice) => `<option value="${escapeHtml(choice.slug)}">${escapeHtml(choice.label)}</option>`
    )
    .join('');
}

function field(label: string, input: string): string {
  return `<p><label>${label} ${input}</label></p>`;
}

/**
 * The form. `refused` names the field the last post was refused for, if any;
 * the refusal line carries no value and no reason.
 */
export function renderDemoRequestForm(choices: DemoRequestChoices, refused?: string): string {
  const notice =
    refused === undefined
      ? ''
      : `<p role="alert" data-field="${escapeHtml(refused)}">DEMO_REQUEST_REFUSED_BODY</p>`;
  const newToGhost =
    '<fieldset><legend>ONBOARDING_NEW_TO_GHOST_QUESTION</legend>' +
    '<label><input type="radio" name="newToGhost" value="yes"> YES_LABEL</label> ' +
    '<label><input type="radio" name="newToGhost" value="no"> NO_LABEL</label></fieldset>';
  return (
    '<h1>DEMO_REQUEST_HEADING</h1><p>DEMO_REQUEST_BODY</p>' +
    notice +
    `<form method="post" action="/request">` +
    field('PUBLICATION_NAME_LABEL', `<input name="publicationName" required maxlength="100">`) +
    field('DESCRIPTION_LABEL', `<textarea name="description" maxlength="500"></textarea>`) +
    field('ACCENT_COLOUR_LABEL', `<input name="accentColour" placeholder="#rrggbb">`) +
    field(
      'THEME_LABEL',
      `<select name="theme"><option value="">NONE_LABEL</option>${options(choices.themes)}</select>`
    ) +
    field(
      'FONT_LABEL',
      `<select name="font"><option value="">NONE_LABEL</option>${options(choices.fonts)}</select>`
    ) +
    field('LOGO_LABEL', `<input name="logo" placeholder="LOGO_BASE64_PLACEHOLDER">`) +
    newToGhost +
    field('ONBOARDING_IMPORT_SOURCE_QUESTION', `<input name="importSource" maxlength="100">`) +
    field(
      'OUTLET_TYPE_LABEL',
      `<select name="outletType" required>${options(choices.outletTypes)}</select>`
    ) +
    `<p>${escapeHtml(DEMO_EXPLAINER_WORDING)}</p>` +
    `<p>${escapeHtml(DEMO_CONSENT_WORDING)}</p>` +
    '<p><button type="submit">SUBMIT_LABEL</button></p></form>'
  );
}
