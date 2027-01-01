import { describe, expect, it } from 'vitest';
import { renderDemoRequestForm } from '../src/frontdoor/demoRequestPage.js';
import { LOOK_SCRIPT } from '../src/frontdoor/lookScript.js';

const NO_CHOICES = { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false };

describe('the sketch beside the choices of how the site looks', () => {
  const page = renderDemoRequestForm(NO_CHOICES, { step: 3, text: {}, refused: [] });

  it('carries the approved caption, exactly', () => {
    expect(page).toContain('<figcaption>How your front page could look.</figcaption>');
  });

  it('shows no words of ours that were not approved', () => {
    const unapproved = [
      'your trial site',
      'Your publication',
      'What it covers, in your words',
      "'Home'",
      "'About'",
      "'Sign in'",
      "'Subscribe'",
      'you@example.com',
    ];
    const shown = page.slice(page.indexOf('<figure'), page.indexOf('</figure>')) + LOOK_SCRIPT;
    const found = unapproved.filter((words) => shown.replaceAll('"', "'").includes(words));
    expect(found).toEqual([]);
  });
});
