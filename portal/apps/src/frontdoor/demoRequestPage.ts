import { OTHER, type CuratedChoice } from 'ghost-platform-portal-data/prospect';
import { escapeHtml } from '../shell/html.js';
import { echoed } from './placeholderGuard.js';
import { DEMO_LOGO_COPY } from './demoLogoCopy.js';
import { LOOK_SCRIPT_PATH } from './lookScript.js';
import { problemLine, TRIAL_NOT_BACKED_UP_NOTE } from './trialNote.js';

/** The step that shows the sketch of the visitor's site beside its choices. */
const HOW_IT_LOOKS_STEP = 3;
/**
 * The sketch the script draws in: a placeholder the script fills, and the approved caption. Empty
 * without script; the form's choices still work.
 */
const LOOK_SKETCH =
  '<figure class="shown" id="look-shown" hidden><div class="win"><div class="win-bar"><i></i><i></i><i></i><span>your trial site</span></div>' +
  '<div class="site" id="look-site" aria-hidden="true"></div></div>' +
  '<figcaption>How your front page could look, with your first stories in it.</figcaption></figure>';

/**
 * The demo request form at the front door: structure, parsing and the
 * field names the route reads. The words a prospect reads are the owner's; one
 * that is not written yet is an ALL_CAPS placeholder. The two onboarding questions are the
 * form's load-bearing content: whether the prospect is new to Ghost, and
 * where they are importing from.
 *
 * The form is four steps, each a page of its own, and needs no script. The
 * server holds nothing between them: a step carries the answers of the others
 * in hidden inputs, and the button pressed names the step to show next.
 */

/**
 * What a prospect agrees to by ticking the box: being contacted. The form shows it beside the box,
 * and the record keeps it, exactly, only when the box was ticked.
 */
export const DEMO_CONSENT_WORDING =
  'Email me about PublicPress plans and services as well. My trial does not depend on this, and I can stop these emails whenever I like.';
/** The sign-in limitation explainer the form shows and the record keeps, exactly. */
export const DEMO_EXPLAINER_WORDING =
  'Only you can log in to your trial site. It sends email to your address and no other, so nobody else can sign up or log in. The site sits behind a passphrase, and anyone you give that to can still read it.';

/** A logo is one image of at most this many bytes, decoded. */
export const MAX_LOGO_BYTES = 1024 * 1024;

/**
 * The shortest description the form takes. The rule is the form's: the table holds shorter ones,
 * recorded before it.
 */
export const DESCRIPTION_MIN = 100;
const DESCRIPTION_MAX = 500;
const LINE_MAX = 100;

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
  importSourceOther: 'importSourceOther',
  outletType: 'outletType',
  outletTypeOther: 'outletTypeOther',
  consent: 'consent',
} as const;

export type DemoField = (typeof DEMO_FIELDS)[keyof typeof DEMO_FIELDS];

/** The name of the form's buttons. The value is the step to show, or `SEND`. */
export const DEMO_GO = 'go';
export const DEMO_SEND = 'send';

/** An answer carried from step to step. Consent is not: it is asked for as the form is sent. */
type CarriedField = Exclude<DemoField, 'consent'>;

/**
 * The form's steps, in order: the one place that says what is asked for and where. A step may be
 * moved, split or joined here, and an answer moved between them; each answer is on one step. The
 * last step asks for nothing: it shows the answers, asks for consent and sends.
 */
const STEPS: readonly {
  readonly name: string;
  readonly heading: string;
  readonly body: string;
  readonly fields: readonly CarriedField[];
}[] = [
  {
    name: 'Your publication',
    heading: 'Tell us about your publication.',
    body: 'A few questions, then we make your trial site.',
    fields: ['publicationName', 'description', 'outletType', 'outletTypeOther'],
  },
  {
    name: 'You and Ghost',
    heading: 'You and Ghost.',
    body: 'Ghost is the software your site runs on. This tells us how much help to offer.',
    fields: ['newToGhost', 'importSource', 'importSourceOther'],
  },
  {
    name: 'How it looks',
    heading: 'How it looks.',
    body: 'Choose how your site starts out. You can change all of it later, or leave it as it is.',
    fields: ['theme', 'accentColour', 'font', 'logo'],
  },
  {
    name: 'Check and send',
    heading: 'Check and send.',
    body: 'Go back if you want to change anything.',
    fields: [],
  },
];
const LAST_STEP = STEPS.length;
/** The answers the form cannot go on without. */
const REQUIRED: readonly CarriedField[] = [
  'publicationName',
  'description',
  'outletType',
  'newToGhost',
];
/**
 * An answer in the prospect's own words, and the choice it belongs to. It is shown, and read, only
 * while that choice is `other`; it may be left empty.
 */
const OWN_WORDS: Readonly<Partial<Record<CarriedField, CarriedField>>> = {
  outletTypeOther: 'outletType',
  importSourceOther: 'importSource',
};
const CARRIED = STEPS.flatMap((step) => step.fields);
/** The answers one step asks for; steps are counted from 1. */
const fieldsOf = (step: number): readonly CarriedField[] => STEPS[step - 1]?.fields ?? [];

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const COLOUR = /^#[0-9a-f]{6}$/;

/** The curated choices the form offers; the data layer refuses any slug not in them. */
export interface DemoRequestChoices {
  readonly themes: readonly CuratedChoice[];
  readonly fonts: readonly CuratedChoice[];
  readonly outletTypes: readonly CuratedChoice[];
  /** The software a prospect may be moving from. */
  readonly platforms: readonly CuratedChoice[];
  /** Whether the form asks for a logo: only where the safety service is there to check one. */
  readonly logos: boolean;
}

/** The answers this form asks for. One it does not ask for is not shown, and not read if it is posted. */
const askedFor = (choices: DemoRequestChoices): readonly CarriedField[] =>
  CARRIED.filter((name) => name !== 'logo' || choices.logos);

type PostedFields = Readonly<Record<string, string | undefined>>;
/** What the prospect has answered so far, as text. An empty answer is absent. */
export type DemoRequestText = Readonly<Partial<Record<CarriedField, string>>>;

/** The answers a sent form carries, with the logo decoded. Absent optional answers are undefined. */
export interface DemoRequestAnswers {
  readonly publicationName: string;
  readonly description: string;
  readonly accentColour?: string | undefined;
  readonly theme?: string | undefined;
  readonly font?: string | undefined;
  readonly logo?: Uint8Array | undefined;
  readonly newToGhost: boolean;
  /** A listed platform's slug, or the prospect's own words for one that is not listed. */
  readonly importSource?: string | undefined;
  readonly outletType: string;
  readonly outletTypeOther?: string | undefined;
  /** True only when the prospect ticked the box. */
  readonly consent: boolean;
}

/** One page of the form: the step, what was answered so far, and the answers refused on it. */
export interface DemoRequestStep {
  readonly step: number;
  readonly text: DemoRequestText;
  readonly refused: readonly DemoField[];
}

export type ParsedDemoRequest =
  | { readonly send: true; readonly answers: DemoRequestAnswers; readonly text: DemoRequestText }
  | ({ readonly send: false } & DemoRequestStep);

/**
 * The posted answers as text. A run of spaces, line breaks or control characters becomes one space
 * and none is kept at either end: the record holds one line for each, a visitor may well press
 * Enter in the description, and text copied from a PDF can hold a character nobody sees.
 */
function readText(fields: PostedFields, choices: DemoRequestChoices): DemoRequestText {
  const text: Partial<Record<CarriedField, string>> = {};
  for (const name of askedFor(choices)) {
    const value = (fields[name] ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
    if (value !== '') text[name] = name === 'accentColour' ? value.toLowerCase() : value;
  }
  for (const name of CARRIED) {
    const choice = OWN_WORDS[name];
    if (choice !== undefined && text[choice] !== OTHER) delete text[name];
  }
  return text;
}

/** The logo's bytes; undefined when the text is not base64 or not of an allowed size. */
function decodeLogo(encoded: string): Uint8Array | undefined {
  if (!BASE64.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length === 0 || bytes.length > MAX_LOGO_BYTES ? undefined : new Uint8Array(bytes);
}

/** Counted as the table counts: one for each character, however it is encoded. */
const lengthOf = (value: string): number => [...value].length;

/** True when the answer, or its absence, can be taken. */
function isTaken(name: CarriedField, text: DemoRequestText, choices: DemoRequestChoices): boolean {
  const value = text[name];
  const listed = (list: readonly CuratedChoice[]) => list.some((choice) => choice.slug === value);
  switch (name) {
    case 'publicationName':
      return value !== undefined && lengthOf(value) <= LINE_MAX;
    case 'description':
      return (
        value !== undefined &&
        lengthOf(value) >= DESCRIPTION_MIN &&
        lengthOf(value) <= DESCRIPTION_MAX
      );
    case 'outletType':
      return listed(choices.outletTypes);
    case 'newToGhost':
      return value === 'yes' || value === 'no';
    case 'importSource':
      return value === undefined || listed(choices.platforms);
    case 'outletTypeOther':
    case 'importSourceOther':
      return value === undefined || lengthOf(value) <= LINE_MAX;
    case 'theme':
      return value === undefined || listed(choices.themes);
    case 'font':
      return value === undefined || listed(choices.fonts);
    case 'accentColour':
      return value === undefined || COLOUR.test(value);
    case 'logo':
      return value === undefined || decodeLogo(value) !== undefined;
  }
}

/** The step a refused answer is shown on; the first one for an answer the form does not ask for. */
export function stepRefusing(field: string, text: DemoRequestText): DemoRequestStep {
  const name = CARRIED.find((carried) => carried === field) ?? DEMO_FIELDS.publicationName;
  return { step: STEPS.findIndex((step) => step.fields.includes(name)) + 1, text, refused: [name] };
}

/**
 * Reads a posted step. A step is reached, and the form sent, only when every
 * step before it can be taken; otherwise the first that cannot is shown again
 * with each answer refused on it. Going back therefore checks nothing ahead.
 * A button the form does not have shows the first step.
 *
 * Only what the form asks for is checked here; the data layer refuses any
 * value the table would refuse, so a value this accepts is never stored
 * unchecked. Only the value `yes` is consent: a missing box or any other value
 * is not, and the request goes on without it.
 */
export function parseDemoRequestForm(
  fields: PostedFields,
  choices: DemoRequestChoices
): ParsedDemoRequest {
  const text = readText(fields, choices);
  const go = fields[DEMO_GO];
  const send = go === DEMO_SEND;
  const wanted = Math.max(1, STEPS.findIndex((_, index) => String(index + 1) === go) + 1);
  const before = send ? LAST_STEP : wanted;
  for (let step = 1; step < before; step += 1) {
    const refused = fieldsOf(step).filter((name) => !isTaken(name, text, choices));
    if (refused.length > 0) return { send: false, step, text, refused };
  }
  const { publicationName, description, outletType, logo } = text;
  if (
    !send ||
    publicationName === undefined ||
    description === undefined ||
    outletType === undefined
  ) {
    return { send: false, step: wanted, text, refused: [] };
  }
  return {
    send: true,
    text,
    answers: {
      publicationName,
      description,
      accentColour: text.accentColour,
      theme: text.theme,
      font: text.font,
      logo: logo === undefined ? undefined : decodeLogo(logo),
      newToGhost: text.newToGhost === 'yes',
      importSource: text.importSourceOther ?? text.importSource,
      outletType,
      outletTypeOther: text.outletTypeOther,
      consent: fields[DEMO_FIELDS.consent] === 'yes',
    },
  };
}

/** Beside the label of an answer the form cannot go on without. The input's `required` says it to a screen reader. */
export const STAR = ' <span class="required" aria-hidden="true">*</span>';
const star = (name: CarriedField) => (REQUIRED.includes(name) ? STAR : '');
const required = (name: CarriedField) => (REQUIRED.includes(name) ? ' required' : '');
export const LEGEND = '<p><span class="required">*</span> Needs an answer</p>';

const LABELS: Readonly<Record<CarriedField, string>> = {
  publicationName: "Your publication's name",
  description: 'What it covers, in 100 characters or more',
  outletType: 'What kind of publication is it?',
  outletTypeOther: 'What kind is it?',
  newToGhost: 'Are you new to Ghost?',
  importSource: 'If you are moving from another platform, which one?',
  importSourceOther: 'Which platform is it?',
  theme: 'Theme',
  accentColour: 'Your colour',
  font: 'Font',
  logo: 'Your logo, if you have one',
};

/** What a refused answer needs, shown beside it. It never repeats the answer. */
function refusalOf(name: CarriedField, value = ''): string {
  switch (name) {
    case 'publicationName':
      return value === '' ? 'Your publication needs a name.' : 'Use 100 characters or fewer.';
    case 'description': {
      const missing = DESCRIPTION_MIN - lengthOf(value);
      if (missing <= 0) return 'Use 500 characters or fewer.';
      return missing === 1
        ? 'A little more: 1 character to go.'
        : `A little more: ${String(missing)} characters to go.`;
    }
    case 'outletType':
    case 'newToGhost':
    case 'theme':
    case 'font':
    case 'importSource':
      return 'Choose one of these.';
    case 'outletTypeOther':
      return 'Use 100 characters or fewer.';
    case 'importSourceOther':
      return 'Use 100 characters or fewer.';
    case 'accentColour':
      return 'Write the colour as # and six letters or numbers, like #3255a4.';
    case 'logo':
      return DEMO_LOGO_COPY.logoRefused;
  }
}

const NO_PREFERENCE = 'No preference';
const YES_OR_NO: readonly CuratedChoice[] = [
  { slug: 'yes', label: 'Yes' },
  { slug: 'no', label: 'No' },
];

/** The inputs of one step, each with what was answered before and why it was refused. */
function stepInputs(
  { text, refused }: DemoRequestStep,
  choices: DemoRequestChoices
): Readonly<Record<CarriedField, () => string>> {
  const value = (name: CarriedField) => echoed(text[name] ?? '');
  const refusal = (name: CarriedField) =>
    refused.includes(name)
      ? `<p id="${name}-refused" data-field="${name}">${refusalOf(name, text[name])}</p>`
      : '';
  const described = (name: CarriedField) =>
    refused.includes(name) ? ` aria-describedby="${name}-refused"` : '';
  const marks = (name: CarriedField) =>
    refused.includes(name) ? ` aria-invalid="true"${described(name)}` : '';
  const labelled = (name: CarriedField, input: string) =>
    `<p><label>${LABELS[name]}${star(name)} ${input}</label></p>${refusal(name)}`;
  const line = (name: CarriedField, attributes: string) =>
    labelled(
      name,
      `<input name="${name}" value="${value(name)}"${required(name)} ${attributes}${marks(name)}>`
    );
  // The stylesheet hides it until its choice is made. A browser that cannot do that shows it always,
  // and what is typed in it counts only with that choice.
  const ownWords = (name: CarriedField) =>
    `<div class="own-words">${line(name, `maxlength="${LINE_MAX}"`)}</div>`;
  const asks = (slug: string) => (slug === OTHER ? ' data-own-words' : '');
  const pick = (name: CarriedField, list: readonly CuratedChoice[]) =>
    `<fieldset${described(name)}><legend>${LABELS[name]}${star(name)}</legend>` +
    list
      .map(
        ({ slug, label }) =>
          `<label><input type="radio" name="${name}" value="${escapeHtml(slug)}"${asks(slug)}${required(name)}${text[name] === slug ? ' checked' : ''}> ${escapeHtml(label)}</label>`
      )
      .join(' ') +
    `</fieldset>${refusal(name)}`;
  const select = (name: CarriedField, list: readonly CuratedChoice[], none: string) =>
    labelled(
      name,
      `<select name="${name}"${marks(name)}><option value="">${none}</option>` +
        list
          .map(
            ({ slug, label }) =>
              `<option value="${escapeHtml(slug)}"${asks(slug)}${text[name] === slug ? ' selected' : ''}>${escapeHtml(label)}</option>`
          )
          .join('') +
        '</select>'
    );
  return {
    publicationName: () => line('publicationName', `maxlength="${LINE_MAX}"`),
    description: () =>
      labelled(
        'description',
        `<textarea name="description"${required('description')} minlength="${DESCRIPTION_MIN}" maxlength="${DESCRIPTION_MAX}"${marks('description')}>${value('description')}</textarea>`
      ),
    outletType: () => pick('outletType', choices.outletTypes),
    outletTypeOther: () => ownWords('outletTypeOther'),
    newToGhost: () => pick('newToGhost', YES_OR_NO),
    importSource: () => select('importSource', choices.platforms, "I'm not moving"),
    importSourceOther: () => ownWords('importSourceOther'),
    theme: () => select('theme', choices.themes, NO_PREFERENCE),
    accentColour: () => line('accentColour', 'placeholder="#3255a4"'),
    font: () => select('font', choices.fonts, NO_PREFERENCE),
    logo: () => line('logo', 'placeholder="One image, up to 1 MB"'),
  };
}

/** The answers, read back before they are sent. A choice is shown by its label, a logo by its presence. */
function summary(text: DemoRequestText, choices: DemoRequestChoices): string {
  const lists: Partial<Record<CarriedField, readonly CuratedChoice[]>> = {
    outletType: choices.outletTypes,
    importSource: choices.platforms,
    newToGhost: YES_OR_NO,
    theme: choices.themes,
    font: choices.fonts,
    logo: [{ slug: text.logo ?? '', label: DEMO_LOGO_COPY.logoChosen }],
  };
  const rows = CARRIED.flatMap((name) => {
    const value = text[name];
    if (value === undefined) return [];
    const label = lists[name]?.find((choice) => choice.slug === value)?.label;
    // A choice is shown by its label, which is owner copy; a typed answer is echoed.
    const shown = label === undefined ? echoed(value) : escapeHtml(label);
    return [`<dt>${LABELS[name]}</dt><dd>${shown}</dd>`];
  });
  return `<dl>${rows.join('')}</dl>`;
}

const button = (go: string, label: string) =>
  `<button type="submit" name="${DEMO_GO}" value="${go}">${label}</button>`;

/**
 * One step of the form; with no page given, the first one, empty. The consent
 * box is never ticked for the prospect and is not required. `offersSignup` adds the
 * link to the paid sign-up, for a person who may use it.
 */
export function renderDemoRequestForm(
  choices: DemoRequestChoices,
  page: DemoRequestStep = { step: 1, text: {}, refused: [] },
  offersSignup = false,
  problemEmail?: string | undefined
): string {
  const { step, text, refused } = page;
  const { heading, body } = STEPS[step - 1]!;
  const inputs = stepInputs(page, choices);
  const here = fieldsOf(step).filter((name) => askedFor(choices).includes(name));
  const carried = CARRIED.filter((name) => !here.includes(name) && text[name] !== undefined);
  const last = step === LAST_STEP;
  return (
    '<ol>' +
    STEPS.map(
      ({ name }, index) => `<li${index + 1 === step ? ' aria-current="step"' : ''}>${name}</li>`
    ).join('') +
    `</ol><h1>${heading}</h1><p>${body}</p>` +
    // Before the first input, so a person reads that the trial is not backed up before they start.
    (step === 1 ? TRIAL_NOT_BACKED_UP_NOTE + problemLine(problemEmail) : '') +
    (step === 1 && offersSignup ? `<p><a href="/signup">Ask for Essentials</a></p>` : '') +
    (refused.length === 0
      ? ''
      : `<p role="alert">We can't use all of your answers yet. The reason is beside each one.</p>`) +
    (here.some((name) => REQUIRED.includes(name)) ? LEGEND : '') +
    // The browser's own messages are off, or they would show in place of the ones here.
    `<form method="post" action="/request" novalidate>` +
    carried
      .map((name) => `<input type="hidden" name="${name}" value="${echoed(text[name] ?? '')}">`)
      .join('') +
    (step === HOW_IT_LOOKS_STEP
      ? `<div class="look"><div class="fields">${here.map((name) => inputs[name]()).join('')}</div>${LOOK_SKETCH}</div>`
      : here.map((name) => inputs[name]()).join('')) +
    (last
      ? summary(text, choices) +
        `<p>${escapeHtml(DEMO_EXPLAINER_WORDING)}</p>` +
        `<p><label><input type="checkbox" name="${DEMO_FIELDS.consent}" value="yes"> ${escapeHtml(DEMO_CONSENT_WORDING)}</label></p>`
      : '') +
    // The way on comes first: it is the button the Enter key presses.
    `<p>${last ? button(DEMO_SEND, 'Make my trial site') : button(String(step + 1), 'Next')}` +
    (step === 1 ? '' : ` ${button(String(step - 1), 'Back')}`) +
    '</p></form>' +
    // The one script of ours: it draws the sketch above from the answers. The form works without it.
    `<script src="${LOOK_SCRIPT_PATH}" defer></script>`
  );
}
