import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DemoRequestErasureOwedError,
  DemoRequestExistsError,
  InvalidDemoRequestError,
  type DemoRequestInput,
} from 'ghost-platform-portal-data/prospect';
import {
  DEMO_CONSENT_WORDING,
  DEMO_EXPLAINER_WORDING,
  DESCRIPTION_MIN,
  renderDemoRequestForm,
  type DemoRequestChoices,
} from '../src/frontdoor/demoRequestPage.js';
import { handleDemoRequest, type DemoRequestRequest } from '../src/frontdoor/demoRequestRoute.js';
import type { LogoVerdictSource } from '../src/frontdoor/logoCheck.js';
import { escapeHtml } from '../src/shell/html.js';
import { staticFile } from '../src/shell/staticFiles.js';
import approved from './fixtures/approvedFormWords.json' with { type: 'json' };

const CHOICES: DemoRequestChoices = {
  themes: [{ slug: 'casper', label: 'THEME_ONE_LABEL' }],
  fonts: [{ slug: 'inter', label: 'FONT_ONE_LABEL' }],
  outletTypes: [
    { slug: 'local-news', label: 'OUTLET_ONE' },
    { slug: 'other', label: 'OUTLET_OTHER' },
  ],
  platforms: [
    { slug: 'substack', label: 'PLATFORM_ONE' },
    { slug: 'other', label: 'PLATFORM_OTHER' },
  ],
  logos: true,
};
const ADDRESS = 'prospect@example.test';
const SUBJECT = 'subject-prospect';
const LOGO = Buffer.from('LOGO_BYTES');
const LOGO_HASH = createHash('sha256').update(LOGO).digest('hex');

/** Exactly as short as the form takes. */
const DESCRIPTION = 'D'.repeat(DESCRIPTION_MIN);

/** The last step, sent, with every answer. */
const FORM = {
  go: 'send',
  publicationName: 'PUBLICATION_NAME',
  description: DESCRIPTION,
  accentColour: '#112233',
  theme: 'casper',
  font: 'inter',
  newToGhost: 'yes',
  importSource: 'substack',
  outletType: 'local-news',
  consent: 'yes',
};

/** A verdict source that answers every hash the same way. */
function verdicts(answer: (hash: string) => unknown): LogoVerdictSource & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    getVerdict: (hash: string) => {
      asked.push(hash);
      return Promise.resolve(answer(hash));
    },
  };
}

const CLEAN = (hash: string) => ({ classification: 'no-known-match', evidence: hash });

function setup(
  options: {
    answer?: (hash: string) => unknown;
    submit?: (input: DemoRequestInput) => Promise<{ demoId: string }>;
    ownRequestState?: (address: string) => Promise<string | null | undefined>;
  } = {}
) {
  const submitted: DemoRequestInput[] = [];
  const source = verdicts(options.answer ?? CLEAN);
  const submit =
    options.submit ??
    ((input: DemoRequestInput) => {
      submitted.push(input);
      return Promise.resolve({ demoId: 'demo-id' });
    });
  const deps = {
    ports: {
      submit: (input: DemoRequestInput) => {
        if (options.submit === undefined) return submit(input);
        submitted.push(input);
        return submit(input);
      },
    },
    choices: CHOICES,
    logo: { verdicts: source },
    ownRequestState: options.ownRequestState ?? (() => Promise.resolve(undefined)),
  };
  const signedIn = (
    fields: Record<string, string | undefined>,
    method = 'POST'
  ): DemoRequestRequest => ({
    method,
    verifiedSubject: SUBJECT,
    verifiedAddress: ADDRESS,
    fields,
  });
  return { deps, submitted, source, signedIn };
}

describe('the demo request form', () => {
  it('links to the paid sign-up on the first step only', () => {
    const link = `<p><a href="/signup">${approved['essentials-link.1']}</a></p>`;
    expect(renderDemoRequestForm(CHOICES)).toContain(link);
    for (const step of [2, 3, 4]) {
      expect(renderDemoRequestForm(CHOICES, { step, text: {}, refused: [] })).not.toContain(
        'href="/signup"'
      );
    }
  });

  it('shows the two onboarding questions, the new-to-Ghost answer and the import source', () => {
    const html = renderDemoRequestForm(CHOICES, { step: 2, text: {}, refused: [] });
    expect(html).toContain(approved['form-ghost.1']);
    expect(html).toContain('name="newToGhost" value="yes"');
    expect(html).toContain('name="newToGhost" value="no"');
    expect(html).toContain(approved['form-ghost.4']);
    expect(html).toContain('name="importSource"');
  });

  it('offers only the curated choices, each by its slug', () => {
    expect(renderDemoRequestForm(CHOICES, { step: 3, text: {}, refused: [] })).toContain(
      '<option value="casper">THEME_ONE_LABEL</option>'
    );
    expect(renderDemoRequestForm(CHOICES)).toContain(
      '<input type="radio" name="outletType" value="local-news" required> OUTLET_ONE'
    );
  });
});

describe('the demo request route', () => {
  it('refuses a request with nobody signed in as 401 and reads or writes nothing', async () => {
    const { deps, submitted } = setup();
    const response = await handleDemoRequest(
      { method: 'POST', verifiedSubject: undefined, verifiedAddress: undefined, fields: FORM },
      deps
    );
    expect(response.status).toBe(401);
    expect(submitted).toHaveLength(0);
  });

  it('serves the form to a signed-in prospect with 200', async () => {
    const { deps, signedIn } = setup();
    const response = await handleDemoRequest(signedIn({}, 'GET'), deps);
    expect(response.status).toBe(200);
    expect(response.body).toContain(approved['form-about.1']);
  });

  it.each([
    ['VERIFIED', true],
    ['WAITING', true],
    ['CLAIMED', true],
    ['PROVISIONING', true],
    ['LIVE', true],
    ['EXTENDED', true],
    ['EXPIRING', true],
    [null, true],
    ['REBUILDING', false],
    ['PROMOTING', false],
    ['PROMOTED', false],
    ['FAILED', false],
    ['KILLED', false],
    ['FROZEN', false],
    ['PURGED', false],
  ])('for state %s, skips the form: %s', async (state, skips) => {
    const { deps, signedIn } = setup({ ownRequestState: () => Promise.resolve(state) });
    const response = await handleDemoRequest(signedIn({}, 'GET'), deps);
    if (skips) {
      expect(response.status).toBe(302);
      expect(response.location).toBe('/trial');
      expect(response.body).toBe('');
    } else {
      expect(response.status).toBe(200);
      expect(response.location).toBeUndefined();
    }
  });

  it('shows the form to a signed-in prospect with no request on record', async () => {
    const { deps, signedIn } = setup({ ownRequestState: () => Promise.resolve(undefined) });
    const response = await handleDemoRequest(signedIn({}, 'GET'), deps);
    expect(response.status).toBe(200);
    expect(response.location).toBeUndefined();
  });

  it('records a signed-in submission with the answers, the verified identity and the ticked consent', async () => {
    const { deps, submitted, signedIn } = setup();
    const response = await handleDemoRequest(signedIn(FORM), deps);
    expect(response.status).toBe(200);
    expect(submitted).toEqual([
      {
        verifiedSubject: SUBJECT,
        verifiedAddress: ADDRESS,
        publicationName: 'PUBLICATION_NAME',
        description: DESCRIPTION,
        accentColour: '#112233',
        theme: 'casper',
        font: 'inter',
        newToGhost: true,
        importSource: 'substack',
        outletType: 'local-news',
        consentWording: DEMO_CONSENT_WORDING,
        explainerWording: DEMO_EXPLAINER_WORDING,
      },
    ]);
  });

  it('asks for consent with an empty box beside its wording, whatever was posted before', async () => {
    const { deps, signedIn } = setup();
    const { status, body } = await handleDemoRequest(signedIn({ ...FORM, go: '4' }), deps);
    expect(status).toBe(200);
    expect(body).toContain(
      `<label><input type="checkbox" name="consent" value="yes"> ${escapeHtml(DEMO_CONSENT_WORDING)}</label>`
    );
    expect(body.split(DEMO_CONSENT_WORDING)).toHaveLength(2);
    expect(body).toContain(`<p>${escapeHtml(DEMO_EXPLAINER_WORDING)}</p>`);
  });

  it('never carries a tick from one step to the next', async () => {
    const { deps, signedIn } = setup();
    for (const go of ['1', '2', '3']) {
      const { body } = await handleDemoRequest(signedIn({ ...FORM, go }), deps);
      expect(body).not.toContain('name="consent"');
    }
  });

  it.each([
    ['no box posted', undefined],
    ['an empty value', ''],
    ['"no"', 'no'],
    ['"on"', 'on'],
    ['"YES"', 'YES'],
  ])('records the request without consent for %s', async (_name, consent) => {
    const { deps, submitted, signedIn } = setup();
    const response = await handleDemoRequest(signedIn({ ...FORM, consent }), deps);
    expect(response.status).toBe(200);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty('consentWording');
    expect(submitted[0]?.explainerWording).toBe(DEMO_EXPLAINER_WORDING);
  });

  it('records the answer "no" to new to Ghost as false, with no import source', async () => {
    const { deps, submitted, signedIn } = setup();
    await handleDemoRequest(signedIn({ ...FORM, newToGhost: 'no', importSource: '' }), deps);
    expect(submitted[0]?.newToGhost).toBe(false);
    expect(submitted[0]?.importSource).toBeUndefined();
  });

  it('refuses a submission without the two shape-checked answers with 422 and writes nothing', async () => {
    const { deps, submitted, signedIn } = setup();
    const response = await handleDemoRequest(signedIn({ ...FORM, newToGhost: 'maybe' }), deps);
    expect(response.body).toContain(approved['errors.3']);
    expect(response.status).toBe(422);
    expect(response.body).toContain('data-field="newToGhost"');
    expect(submitted).toHaveLength(0);
  });

  it('passes a clean logo hash to the write, after the safety service has named it', async () => {
    const { deps, submitted, signedIn, source } = setup();
    const response = await handleDemoRequest(
      signedIn({ ...FORM, logo: LOGO.toString('base64') }),
      deps
    );
    expect(response.status).toBe(200);
    expect(source.asked).toEqual([LOGO_HASH]);
    expect(submitted[0]?.logoHash).toBe(LOGO_HASH);
  });

  it('refuses a test-listed logo with 422 and writes no row', async () => {
    const { deps, submitted, signedIn } = setup({
      answer: () => ({ classification: 'test' }),
    });
    const response = await handleDemoRequest(
      signedIn({ ...FORM, logo: LOGO.toString('base64') }),
      deps
    );
    expect(response.status).toBe(422);
    expect(response.body).toContain('data-field="logo"');
    expect(submitted).toHaveLength(0);
  });

  it('refuses a logo the safety service could not check, with no row', async () => {
    const { deps, submitted, signedIn } = setup({ answer: () => undefined });
    const response = await handleDemoRequest(
      signedIn({ ...FORM, logo: LOGO.toString('base64') }),
      deps
    );
    expect(response.status).toBe(422);
    expect(submitted).toHaveLength(0);
  });

  it('refuses a logo that is not base64 with 422 before the safety service is asked', async () => {
    const { deps, source, signedIn } = setup();
    const response = await handleDemoRequest(signedIn({ ...FORM, logo: 'not base64!' }), deps);
    expect(response.status).toBe(422);
    expect(source.asked).toHaveLength(0);
  });

  it('answers 422 when the write names an invalid field, and 409 when an open request exists', async () => {
    const invalid = setup({
      submit: () => Promise.reject(new InvalidDemoRequestError('publicationName')),
    });
    const refused = await handleDemoRequest(invalid.signedIn(FORM), invalid.deps);
    expect(refused.status).toBe(422);
    expect(refused.body).toContain('data-field="publicationName"');
    const exists = setup({ submit: () => Promise.reject(new DemoRequestExistsError()) });
    const open = await handleDemoRequest(exists.signedIn(FORM), exists.deps);
    expect(open.status).toBe(409);
    expect(open.body).toContain('You already have a trial.');
    // No link until the owner's words exist: a placeholder link would make the front door answer 404.
    expect(open.body).not.toContain('TRIAL_LINK_TEXT');
  });

  it('answers someone who asked to be erased with 409 and a page of its own', async () => {
    const owed = setup({ submit: () => Promise.reject(new DemoRequestErasureOwedError()) });
    const response = await handleDemoRequest(owed.signedIn(FORM), owed.deps);
    expect(response.status).toBe(409);
    expect(response.body).toContain('Until we have, you cannot start a trial with this log-in.');
  });

  it('answers 405 to a method the form does not take', async () => {
    const { deps, signedIn } = setup();
    expect((await handleDemoRequest(signedIn({}, 'DELETE'), deps)).status).toBe(405);
  });
});

/** The answers a page would post again: what its inputs hold, hidden ones included. */
function held(body: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [tag] of body.matchAll(/<input [^>]*>/g)) {
    const name = /name="([^"]*)"/.exec(tag)?.[1];
    const value = /value="([^"]*)"/.exec(tag)?.[1];
    if (name === undefined || value === undefined || value === '') continue;
    if (/type="(?:radio|checkbox)"/.test(tag) && !tag.includes(' checked')) continue;
    found[name] = value;
  }
  const description = /<textarea[^>]*>([^<]*)<\/textarea>/.exec(body)?.[1];
  if (description !== undefined && description !== '') found['description'] = description;
  for (const [, name, options] of body.matchAll(/<select name="([^"]*)"[^>]*>(.*?)<\/select>/g)) {
    const chosen = /value="([^"]*)"(?: data-own-words)? selected/.exec(options!)?.[1];
    if (chosen !== undefined) found[name!] = chosen;
  }
  return found;
}

/** Every answer the form carries from step to step: all but the button pressed and the consent. */
const ANSWERS = Object.fromEntries(
  Object.entries(FORM).filter(([name]) => name !== 'go' && name !== 'consent')
);

/** The approved message, with its example number changed for this one. */
const toGo = (missing: number) => approved['errors.2'].replace('40', String(missing));

describe('the words the owner approved', () => {
  const page = (step: number) =>
    renderDemoRequestForm(CHOICES, { step, text: {}, refused: ['newToGhost'] });
  /** What one element holds, and nothing around it. */
  const inside = (body: string, pattern: RegExp) => [...body.matchAll(pattern)].map((m) => m[1]);

  it('names the four steps on every page', () => {
    const names = [1, 2, 3, 4].map((n) => approved[`steps.${n}` as keyof typeof approved]);
    for (const step of [1, 2, 3, 4]) {
      expect(inside(page(step), /<li[^>]*>([^<]*)<\/li>/g)).toEqual(names);
    }
  });

  it('heads each step', () => {
    for (const [step, heading, line] of [
      [1, approved['form-head.1'], approved['form-head.2']],
      [2, approved['ghost.1'], approved['ghost.2']],
      [3, approved['look.1'], approved['look.2']],
      [4, approved['form-check.1'], approved['form-check.2']],
    ] as const) {
      expect(inside(page(step), /<h1>([^<]*)<\/h1><p>[^<]*<\/p>/g)).toEqual([heading]);
      expect(inside(page(step), /<h1>[^<]*<\/h1><p>([^<]*)<\/p>/g)).toEqual([line]);
    }
  });

  it('asks each question, offers each button and warns in those words', () => {
    const shown: [number, readonly (keyof typeof approved)[]][] = [
      [
        1,
        [
          'form-head.3',
          'form-about.1',
          'form-about.2',
          'form-kind.1',
          'form-kind-other.1',
          'form-send.1',
        ],
      ],
      [
        2,
        [
          'form-platforms.1',
          'form-platforms.12',
          'form-ghost.1',
          'form-ghost.2',
          'form-ghost.3',
          'form-ghost.4',
          'form-send.2',
        ],
      ],
      [3, ['form-look.1', 'form-look.2', 'form-look.3', 'form-look.4', 'form-send.1']],
      [4, ['form-send.2', 'form-send.3', 'form-refused.1']],
    ];
    for (const [step, keys] of shown) {
      for (const key of keys) expect(page(step)).toContain(approved[key]);
    }
    expect(DEMO_CONSENT_WORDING).toBe(approved['consent.1']);
    expect(DEMO_EXPLAINER_WORDING).toBe(approved['login-only.1']);
  });

  it('answers in those words when nobody is signed in, when it is sent, and for a second trial', async () => {
    const { deps, signedIn } = setup();
    const out = await handleDemoRequest({ ...signedIn(FORM), verifiedSubject: undefined }, deps);
    expect(out.body).toContain(
      `<h1>${approved['login-first.1']}</h1><p>${approved['login-first.2']}</p>`
    );
    const sent = await handleDemoRequest(signedIn(FORM), deps);
    expect(sent.body).toContain(`<h1>${approved['sent-thanks.1']}</h1>`);
    const again = setup({ submit: () => Promise.reject(new DemoRequestExistsError()) });
    expect((await handleDemoRequest(again.signedIn(FORM), again.deps)).body).toBe(
      `<h1><a href="/trial">${approved['sent-exists.1']}</a></h1><p>${approved['sent-exists.2']}</p>`
    );
  });

  it("shows its own messages, never the browser's", () => {
    for (const step of [1, 2, 3, 4]) expect(page(step)).toContain(' novalidate>');
  });
});

describe('the four steps', () => {
  it('walks to the last step and back with every answer kept, and records nothing on the way', async () => {
    const { deps, submitted, signedIn } = setup();
    const headings = [
      approved['form-head.1'],
      approved['ghost.1'],
      approved['look.1'],
      approved['form-check.1'],
    ];
    let answers: Record<string, string> = ANSWERS;
    for (const go of ['2', '3', '4', '3', '2', '1']) {
      const response = await handleDemoRequest(signedIn({ ...answers, go }), deps);
      expect(response.status).toBe(200);
      expect(response.body).toContain(`<h1>${headings[Number(go) - 1]!}</h1>`);
      answers = held(response.body);
      expect(answers).toEqual(ANSWERS);
    }
    expect(submitted).toHaveLength(0);
  });

  it.each([
    ['publicationName', '', '2', approved['form-head.1'], approved['errors.1']],
    [
      'publicationName',
      'N'.repeat(101),
      '2',
      approved['form-head.1'],
      approved['form-name-long.1'],
    ],
    ['description', '', '2', approved['form-head.1'], toGo(DESCRIPTION_MIN)],
    ['description', 'D'.repeat(60), '2', approved['form-head.1'], approved['errors.2']],
    ['description', 'D'.repeat(501), '2', approved['form-head.1'], approved['form-about-long.1']],
    [
      'description',
      'D'.repeat(DESCRIPTION_MIN - 1),
      '2',
      approved['form-head.1'],
      approved['form-one-left.1'],
    ],
    ['outletType', '', '2', approved['form-head.1'], approved['errors.3']],
    ['newToGhost', '', '3', approved['ghost.1'], approved['errors.3']],
    ['importSource', 'not-listed', '3', approved['ghost.1'], approved['errors.3']],
    ['accentColour', 'red', '4', approved['look.1'], approved['form-cant-use.1']],
  ])(
    'names %s as "%s" on its own step, going on or sending, and keeps the rest',
    async (name, value, next, heading, refusal) => {
      const { deps, submitted, signedIn } = setup();
      const { [name]: _left, ...others } = ANSWERS;
      // A drop-down cannot show what is not on its list; every other box keeps what was typed.
      const kept = value === '' || name === 'importSource' ? others : { ...others, [name]: value };
      for (const go of [next, 'send']) {
        const { status, body } = await handleDemoRequest(
          signedIn({ ...ANSWERS, [name]: value, go }),
          deps
        );
        expect(status).toBe(422);
        expect(body).toContain(`<h1>${heading}</h1>`);
        expect(body.match(/data-field="[^"]*"/g)).toEqual([`data-field="${name}"`]);
        expect(body).toContain(refusal);
        expect(held(body)).toEqual(kept);
      }
      expect(submitted).toHaveLength(0);
    }
  );

  it.each(['theme', 'font'])('asks for one of the list when the %s is not on it', async (name) => {
    const { deps, signedIn } = setup();
    const { status, body } = await handleDemoRequest(
      signedIn({ ...ANSWERS, [name]: 'not-on-the-list', go: '4' }),
      deps
    );
    expect(status).toBe(422);
    expect(body).toContain(`data-field="${name}">${approved['errors.3']}</p>`);
  });

  it('names every answer left out of a step at once', async () => {
    const { deps, signedIn } = setup();
    const { body } = await handleDemoRequest(signedIn({ go: '2' }), deps);
    expect(body.match(/data-field="[^"]*"/g)).toEqual([
      'data-field="publicationName"',
      'data-field="description"',
      'data-field="outletType"',
    ]);
  });

  it('records nothing for a button the form does not have, and shows the first step', async () => {
    const { deps, submitted, signedIn } = setup();
    for (const go of [undefined, '', '5', '0', 'SEND']) {
      const response = await handleDemoRequest(signedIn({ ...FORM, go }), deps);
      expect(response.status).toBe(200);
      expect(response.body).toContain(`<h1>${approved['form-head.1']}</h1>`);
    }
    expect(submitted).toHaveLength(0);
  });

  it('marks the four required answers and says what the mark means', () => {
    const star = ' <span class="required" aria-hidden="true">*</span>';
    const first = renderDemoRequestForm(CHOICES);
    const second = renderDemoRequestForm(CHOICES, { step: 2, text: {}, refused: [] });
    for (const label of [
      approved['form-about.1'],
      approved['form-about.2'],
      approved['form-kind.1'],
    ]) {
      expect(first).toContain(label + star);
    }
    expect(second).toContain(approved['form-ghost.1'] + star);
    expect(second).not.toContain(approved['form-ghost.4'] + star);
    for (const html of [first, second]) {
      expect(html).toContain(`<span class="required">*</span> ${approved['form-head.3']}`);
    }
  });

  it('takes a description typed over several lines as one line', async () => {
    const { deps, submitted, signedIn } = setup();
    const description = ` ${'D'.repeat(60)}\r\n\r\n${'E'.repeat(60)}\n`;
    expect((await handleDemoRequest(signedIn({ ...FORM, description }), deps)).status).toBe(200);
    expect(submitted[0]?.description).toBe(`${'D'.repeat(60)} ${'E'.repeat(60)}`);
  });

  it('takes text with a character nobody can see, which the record would refuse', async () => {
    const { deps, submitted, signedIn } = setup();
    const answers = {
      publicationName: 'The\u0000 Bugle\u007f',
      description: `${'D'.repeat(60)}\u0002${'E'.repeat(60)}`,
      importSource: 'other',
      importSourceOther: 'Our\u001b own',
    };
    expect((await handleDemoRequest(signedIn({ ...FORM, ...answers }), deps)).status).toBe(200);
    expect(submitted[0]).toMatchObject({
      publicationName: 'The Bugle',
      description: `${'D'.repeat(60)} ${'E'.repeat(60)}`,
      importSource: 'Our own',
    });
  });

  it('does not count spaces towards the shortest description', async () => {
    const { deps, submitted, signedIn } = setup();
    const description = `D${' '.repeat(DESCRIPTION_MIN)}D`;
    expect((await handleDemoRequest(signedIn({ ...FORM, description }), deps)).status).toBe(422);
    expect(submitted).toHaveLength(0);
  });

  it('shows an answer as text, never as markup, in every place it is held', async () => {
    const { deps, signedIn } = setup();
    const publicationName = '"><script>NAME</script>';
    for (const go of ['1', '2', '4']) {
      const { body } = await handleDemoRequest(signedIn({ ...FORM, publicationName, go }), deps);
      expect(body).not.toContain('<script>');
      expect(body).toContain('&quot;&gt;&lt;script&gt;NAME&lt;/script&gt;');
    }
  });

  it('asks for no logo, and reads none that is posted, where a logo cannot be checked', async () => {
    const { deps, submitted, source, signedIn } = setup();
    const closed = { ...deps, choices: { ...CHOICES, logos: false } };
    const logo = LOGO.toString('base64');
    for (const [choices, shown] of [
      [CHOICES, true],
      [closed.choices, false],
    ] as const) {
      const look = renderDemoRequestForm(choices, { step: 3, text: {}, refused: [] });
      expect(look.includes(approved['form-logo.1'])).toBe(shown);
    }
    const last = await handleDemoRequest(signedIn({ ...FORM, logo, go: '4' }), closed);
    expect(last.body).not.toContain(logo);
    expect(last.body).not.toContain('LOGO_CHOSEN');
    expect((await handleDemoRequest(signedIn({ ...FORM, logo }), closed)).status).toBe(200);
    expect(source.asked).toEqual([]);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty('logoHash');
  });

  it('does not hold a refused logo on the page that comes back', async () => {
    const { deps, signedIn } = setup({ answer: () => ({ classification: 'test' }) });
    const logo = LOGO.toString('base64');
    const { body } = await handleDemoRequest(signedIn({ ...FORM, logo }), deps);
    expect(body).toContain('LOGO_REFUSED');
    expect(body).not.toContain(logo);
    expect(held(body)).toEqual(ANSWERS);
  });
});

describe("an answer in the prospect's own words", () => {
  const CASES = [
    ['outletType', 'outletTypeOther', 1, 'local-news', approved['form-name-long.2']],
    ['importSource', 'importSourceOther', 2, 'substack', approved['form-cant-use.2']],
  ] as const;

  it.each(CASES)(
    'is asked for with %s, labelled, and marked for the stylesheet',
    (choice, own, step) => {
      const html = renderDemoRequestForm(CHOICES, {
        step,
        text: { [choice]: 'other' },
        refused: [],
      });
      expect(html).toMatch(
        new RegExp(
          `<div class="own-words"><p><label>[^<]+ <input name="${own}" value="" maxlength="100">`
        )
      );
      expect(html.match(/ value="other" data-own-words/g)).toHaveLength(1);
      expect(html.match(/ data-own-words/g)).toHaveLength(1);
      expect(staticFile('/shell.css')?.body.toString('utf8')).toMatch(
        /form:not\(:has\(\[data-own-words\]:checked\)\) \.own-words\s*\{\s*display:\s*none;?\s*\}/
      );
    }
  );

  it.each(CASES)('beside %s, is carried, read back and recorded', async (choice, own) => {
    const { deps, submitted, signedIn } = setup();
    const answers = { ...ANSWERS, [choice]: 'other', [own]: 'OWN_WORDS' };
    for (const go of ['1', '2', '3', '4']) {
      const { body } = await handleDemoRequest(signedIn({ ...answers, go }), deps);
      expect(held(body)).toEqual(answers);
      if (go === '4') expect(body).toContain('<dd>OWN_WORDS</dd>');
    }
    await handleDemoRequest(signedIn({ ...answers, go: 'send' }), deps);
    expect(submitted[0]?.[choice === 'outletType' ? 'outletTypeOther' : 'importSource']).toBe(
      'OWN_WORDS'
    );
  });

  it.each(CASES)('beside %s, may be left empty', async (choice, own) => {
    const { deps, submitted, signedIn } = setup();
    await handleDemoRequest(signedIn({ ...FORM, [choice]: 'other', [own]: ' ' }), deps);
    expect(submitted[0]?.[choice]).toBe('other');
    expect(submitted[0]?.outletTypeOther).toBeUndefined();
  });

  it.each(CASES)(
    'beside %s, counts for nothing with another choice, however long',
    async (choice, own, _step, listed) => {
      const { deps, submitted, signedIn } = setup();
      for (const value of ['OWN_WORDS', 'W'.repeat(101)]) {
        const answers = { ...ANSWERS, [choice]: listed, [own]: value };
        const { status, body } = await handleDemoRequest(signedIn({ ...answers, go: '4' }), deps);
        expect(status).toBe(200);
        expect(body).not.toContain(value);
        await handleDemoRequest(signedIn({ ...answers, go: 'send' }), deps);
      }
      expect(submitted).toHaveLength(2);
      for (const row of submitted) {
        expect(row[choice]).toBe(listed);
        expect(row.outletTypeOther).toBeUndefined();
      }
    }
  );

  it.each(CASES)(
    'beside %s, takes 100 characters and no more',
    async (choice, own, step, _listed, refusal) => {
      const { deps, submitted, signedIn } = setup();
      const send = (length: number) =>
        handleDemoRequest(
          signedIn({ ...FORM, [choice]: 'other', [own]: 'W'.repeat(length) }),
          deps
        );
      const refused = await send(101);
      expect(refused.status).toBe(422);
      expect(refused.body).toContain(`data-field="${own}">${refusal}</p>`);
      expect(refused.body.match(/data-field=/g)).toHaveLength(1);
      expect(refused.body).toContain(`<li aria-current="step">${approved[`steps.${step}`]}</li>`);
      expect(submitted).toHaveLength(0);
      expect((await send(100)).status).toBe(200);
    }
  );
});
