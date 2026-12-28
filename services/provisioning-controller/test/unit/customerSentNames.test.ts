import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { customerWidgetSettings } from '../../src/stackFromRow.js';

// Why: the names this builder sends a customer's site are pinned against the platform's contract
// file (render-core/contract/tenant-entry.json), which the host program vendors. One list here, one
// list there, one file both sides hold: a name missing from either side fails a test.
const CONTRACT = JSON.parse(
  readFileSync(
    new URL('../../../../render-core/contract/tenant-entry.json', import.meta.url),
    'utf8'
  )
) as { environmentNames: string[] };

/** The twelve names: seven widget addresses, three switches, two code-injection pins. */
const SENT: readonly string[] = [
  'announcementBar__url',
  'adminToolbar__url',
  'client_sentry__disabled',
  'comments__url',
  'hostSettings__settingsOverrides__codeinjection_foot',
  'hostSettings__settingsOverrides__codeinjection_head',
  'hostSettings__settingsOverrides__firstpromoter',
  'hostSettings__settingsOverrides__transistor',
  'portal__url',
  'signupForm__url',
  'sodoSearch__styles',
  'sodoSearch__url',
].sort();

describe('the names this builder sends a customer site', () => {
  const sent = Object.keys(customerWidgetSettings('https://blog.example.invalid')).sort();

  it('are exactly the twelve pinned names', () => {
    expect(sent).toEqual(SENT);
  });

  it('are all names the platform contract allows', () => {
    expect(SENT.filter((name) => !CONTRACT.environmentNames.includes(name))).toEqual([]);
  });

  it('pin the two code-injection boxes empty', () => {
    const settings = customerWidgetSettings('https://blog.example.invalid');
    expect(settings.hostSettings__settingsOverrides__codeinjection_foot).toBe('');
    expect(settings.hostSettings__settingsOverrides__codeinjection_head).toBe('');
  });

  it('control: dropping one pinned name is reported', () => {
    const head = 'hostSettings__settingsOverrides__codeinjection_head';
    const withoutHead = sent.filter((name) => name !== head);
    expect(SENT.filter((name) => !withoutHead.includes(name))).toEqual([head]);
  });
});
