import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEMO_REQUEST_CONTENT_SECURITY_POLICY,
  PORTAL_CONTENT_SECURITY_POLICY,
} from '../src/contentSecurityPolicy.js';

const POLICY =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const APPS = ['../src/shell/app.ts', '../src/frontdoor/app.ts'];

describe("the portal's Content-Security-Policy has one home", () => {
  // Each application imports the policy; neither may type it out again.
  it.each(APPS)('%s does not spell out the policy', (path) => {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    expect(source, `${path} must import PORTAL_CONTENT_SECURITY_POLICY`).not.toContain(
      'default-src'
    );
  });

  it('is exactly the one policy every portal page is served with', () => {
    expect(PORTAL_CONTENT_SECURITY_POLICY).toBe(POLICY);
  });
});

describe("the form's policy opens one thing: a script of our own", () => {
  it('is the portal policy with script-src self added, and nothing else changed', () => {
    expect(DEMO_REQUEST_CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    );
  });
});
