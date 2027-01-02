import { describe, expect, it } from 'vitest';
import {
  NO_TRIAL,
  NOT_STARTED,
  NOT_STARTED_PAGE,
  elapsedShare,
  formatTrialDate,
  renderTrialPage,
  siteAddress,
  type TrialView,
} from '../src/frontdoor/trialPage.js';

const ZONE = 'demo.example.test';

const trial: TrialView & { readonly endsAt: Date } = {
  label: 'example-site',
  startsAt: new Date('2027-01-01T00:00:00Z'),
  endsAt: new Date('2027-01-08T00:00:00Z'),
  state: 'ACTIVE_STATE',
};

describe('the signed-in customer trial page', () => {
  it('shows the address, the end date, the state and the progress of a trial', () => {
    const html = renderTrialPage(trial, new Date('2027-01-05T00:00:00Z'), ZONE);
    expect(html).toContain('https://example-site.demo.example.test');
    expect(html).toContain('8 January 2027');
    expect(html).toContain('<dt>State</dt><dd>Unknown</dd>');
    expect(html).toContain('<progress value="57" max="100" aria-label="Time used"');
  });

  it('does not render the extension link while /extension is unmounted', () => {
    const html = renderTrialPage(
      { ...trial, state: 'LIVE' },
      new Date('2027-01-05T00:00:00Z'),
      ZONE
    );
    expect(html).not.toContain('href="/extension"');
    expect(html).not.toContain('Extend my trial');
  });

  it('links to /end from a running trial, with the placeholder words until the owner approves them', () => {
    const html = renderTrialPage(
      { ...trial, state: 'LIVE' },
      new Date('2027-01-05T00:00:00Z'),
      ZONE
    );
    expect(html).toContain('<a href="/end">END_TRIAL_LINK</a>');
  });

  it('does not link to /end once the trial has ended', () => {
    const html = renderTrialPage(
      { ...trial, state: 'KILLED' },
      new Date('2027-01-05T00:00:00Z'),
      ZONE
    );
    expect(html).not.toContain('href="/end"');
  });

  it('shows the approved state words for a state the owner gave words to', () => {
    const html = renderTrialPage(
      { ...trial, state: 'LIVE' },
      new Date('2027-01-05T00:00:00Z'),
      ZONE
    );
    expect(html).toContain('<dt>State</dt><dd>Running</dd>');
  });

  it('shows the site as a web address under the demo zone, not the bare label', () => {
    const html = renderTrialPage(trial, new Date('2027-01-05T00:00:00Z'), ZONE);
    expect(html).toContain('<dd>https://example-site.demo.example.test</dd>');
    expect(siteAddress('example-site', ZONE)).toBe('https://example-site.demo.example.test');
  });

  it('shows the not-started message for a request whose site has no lease yet', () => {
    expect(renderTrialPage(NOT_STARTED, new Date('2027-01-05T00:00:00Z'), ZONE)).toBe(
      NOT_STARTED_PAGE
    );
    expect(renderTrialPage(NOT_STARTED, new Date(), ZONE)).not.toContain('NO_TRIAL');
  });

  it('shows no end date and no progress bar for a trial the owner gave no end date', () => {
    const html = renderTrialPage(
      { ...trial, endsAt: null },
      new Date('2027-01-05T00:00:00Z'),
      ZONE
    );
    expect(html).toContain('<dd>No end date</dd>');
    expect(html).not.toContain('8 January 2027');
    expect(html).not.toContain('<progress');
    expect(html).toContain('<dd>Unknown</dd>');
  });

  it('shows the plain placeholder message for a customer with no trial', () => {
    expect(renderTrialPage(undefined, new Date('2027-01-05T00:00:00Z'), ZONE)).toBe(NO_TRIAL);
    expect(NO_TRIAL).toContain('<h1>No trial yet.</h1>');
    expect(NO_TRIAL).toContain('There is no trial on this log-in.');
    expect(NO_TRIAL).toContain('Request a trial');
    expect(NO_TRIAL).toContain('href="/request"');
    expect(NO_TRIAL).not.toContain('href="/account"');
  });

  it('escapes the label so the page never carries markup from the database', () => {
    const html = renderTrialPage(
      { ...trial, label: '<b>x</b>' },
      new Date('2027-01-05T00:00:00Z'),
      ZONE
    );
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('<b>x</b>');
  });

  it('clamps the progress to the trial before it starts and after it ends', () => {
    expect(elapsedShare(trial, new Date('2026-12-01T00:00:00Z'))).toBe(0);
    expect(elapsedShare(trial, new Date('2027-02-01T00:00:00Z'))).toBe(1);
  });

  it('treats a trial with no length as finished', () => {
    expect(elapsedShare({ ...trial, endsAt: trial.startsAt }, new Date())).toBe(1);
  });

  it('formats dates the way a person writes them, in UTC', () => {
    expect(formatTrialDate(new Date('2027-03-02T23:30:00Z'))).toBe('2 March 2027');
  });
});
