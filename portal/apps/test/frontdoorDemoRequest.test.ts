import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DemoRequestExistsError,
  InvalidDemoRequestError,
  type DemoRequestInput,
} from 'ghost-platform-portal-data/prospect';
import {
  DEMO_CONSENT_WORDING,
  DEMO_EXPLAINER_WORDING,
  renderDemoRequestForm,
  type DemoRequestChoices,
} from '../src/frontdoor/demoRequestPage.js';
import { handleDemoRequest, type DemoRequestRequest } from '../src/frontdoor/demoRequestRoute.js';
import type { LogoVerdictSource } from '../src/frontdoor/logoCheck.js';
import { escapeHtml } from '../src/shell/html.js';

const CHOICES: DemoRequestChoices = {
  themes: [{ slug: 'theme-one', label: 'THEME_ONE_LABEL' }],
  fonts: [{ slug: 'font-one', label: 'FONT_ONE_LABEL' }],
  outletTypes: [{ slug: 'outlet-type', label: 'OUTLET_TYPE_ONE_LABEL' }],
};
const ADDRESS = 'prospect@example.test';
const SUBJECT = 'subject-prospect';
const LOGO = Buffer.from('LOGO_BYTES');
const LOGO_HASH = createHash('sha256').update(LOGO).digest('hex');

const FORM = {
  publicationName: 'PUBLICATION_NAME',
  description: 'DESCRIPTION',
  accentColour: '#112233',
  theme: 'theme-one',
  font: 'font-one',
  newToGhost: 'yes',
  importSource: 'IMPORT_SOURCE',
  outletType: 'outlet-type',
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
  it('shows the two onboarding questions, the new-to-Ghost answer and the import source', () => {
    const html = renderDemoRequestForm(CHOICES);
    expect(html).toContain('ONBOARDING_NEW_TO_GHOST_QUESTION');
    expect(html).toContain('name="newToGhost" value="yes"');
    expect(html).toContain('name="newToGhost" value="no"');
    expect(html).toContain('ONBOARDING_IMPORT_SOURCE_QUESTION');
    expect(html).toContain('name="importSource"');
  });

  it('offers only the curated choices, each by its slug', () => {
    const html = renderDemoRequestForm(CHOICES);
    expect(html).toContain('<option value="theme-one">THEME_ONE_LABEL</option>');
    expect(html).toContain('<option value="outlet-type">OUTLET_TYPE_ONE_LABEL</option>');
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
    expect(response.body).toContain('ONBOARDING_NEW_TO_GHOST_QUESTION');
  });

  it('records a signed-in submission with the answers, the verified identity and the consent wording', async () => {
    const { deps, submitted, signedIn } = setup();
    const response = await handleDemoRequest(signedIn(FORM), deps);
    expect(response.status).toBe(200);
    expect(submitted).toEqual([
      {
        verifiedSubject: SUBJECT,
        verifiedAddress: ADDRESS,
        publicationName: 'PUBLICATION_NAME',
        description: 'DESCRIPTION',
        accentColour: '#112233',
        theme: 'theme-one',
        font: 'font-one',
        newToGhost: true,
        importSource: 'IMPORT_SOURCE',
        outletType: 'outlet-type',
        consentWording: DEMO_CONSENT_WORDING,
        explainerWording: DEMO_EXPLAINER_WORDING,
      },
    ]);
  });

  it('shows the visitor every wording it records, on the form and on a refused one', async () => {
    const { deps, submitted, signedIn } = setup();
    const form = await handleDemoRequest(signedIn({}, 'GET'), deps);
    const refused = await handleDemoRequest(signedIn({ ...FORM, publicationName: '' }), deps);
    expect(refused.status).toBe(422);
    await handleDemoRequest(signedIn(FORM), deps);
    expect(submitted).toHaveLength(1);
    for (const { consentWording, explainerWording } of submitted) {
      for (const wording of [consentWording, explainerWording]) {
        expect(form.body).toContain(`<p>${escapeHtml(wording)}</p>`);
        expect(refused.body).toContain(`<p>${escapeHtml(wording)}</p>`);
      }
    }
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
    expect((await handleDemoRequest(invalid.signedIn(FORM), invalid.deps)).status).toBe(422);
    const exists = setup({ submit: () => Promise.reject(new DemoRequestExistsError()) });
    expect((await handleDemoRequest(exists.signedIn(FORM), exists.deps)).status).toBe(409);
  });

  it('answers 405 to a method the form does not take', async () => {
    const { deps, signedIn } = setup();
    expect((await handleDemoRequest(signedIn({}, 'DELETE'), deps)).status).toBe(405);
  });
});
