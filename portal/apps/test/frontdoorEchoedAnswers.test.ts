import { describe, expect, it } from 'vitest';
import { renderAccountForm } from '../src/frontdoor/accountPage.js';
import {
  renderDemoRequestForm,
  type DemoRequestChoices,
} from '../src/frontdoor/demoRequestPage.js';
import { echoed, unfilledSlots } from '../src/frontdoor/placeholderGuard.js';

const CHOICES: DemoRequestChoices = {
  themes: [],
  fonts: [],
  outletTypes: [{ slug: 'local', label: 'Local' }],
  platforms: [],
  logos: false,
};

describe('a typed answer is never read as an unfilled slot', () => {
  it('writes the underscore as a character reference', () => {
    expect(echoed('AB_CD')).toBe('AB&#95;CD');
    expect(echoed('<b>"x"</b>')).toBe('&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
    expect(unfilledSlots(`<input value="${echoed('AB_CD')}">`)).toEqual([]);
  });

  it('still finds a real placeholder beside an echoed answer', () => {
    const page = `<h1>ACCOUNT_HEADING</h1><input value="${echoed('AB_CD')}">`;
    expect(unfilledSlots(page)).toEqual(['ACCOUNT_HEADING']);
  });

  it('keeps the answer in the sign-up account form without a slot', () => {
    const html = renderAccountForm({ givenName: 'AB_CD', familyName: 'EF_GH' });
    expect(html).toContain('value="AB&#95;CD"');
    expect(unfilledSlots(html)).toEqual([]);
  });

  it('keeps the answer in every demo request step without a slot', () => {
    for (let step = 1; step <= 8; step += 1) {
      const html = renderDemoRequestForm(CHOICES, {
        step,
        text: {
          publicationName: 'AB_CD',
          description: 'x'.repeat(120),
          outletType: 'local',
          newToGhost: 'no',
          outletTypeOther: 'EF_GH',
        },
        refused: [],
      });
      expect(unfilledSlots(html), `step ${String(step)}`).toEqual([]);
    }
  });

  it('keeps the answer in a refused field, where it is echoed back', () => {
    const html = renderDemoRequestForm(CHOICES, {
      step: 1,
      text: { publicationName: 'AB_CD' },
      refused: ['publicationName'],
    });
    expect(html).toContain('value="AB&#95;CD"');
    expect(unfilledSlots(html)).toEqual([]);
  });

  it('keeps the answer in the summary and the hidden inputs of the last step', () => {
    const html = renderDemoRequestForm(CHOICES, {
      step: 8,
      text: {
        publicationName: 'AB_CD',
        description: 'x'.repeat(120),
        outletType: 'local',
        newToGhost: 'no',
      },
      refused: [],
    });
    expect(html).toContain('AB&#95;CD');
    expect(unfilledSlots(html)).toEqual([]);
  });
});
