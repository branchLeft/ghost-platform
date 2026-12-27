import { describe, expect, it } from 'vitest';
import { signInRefusedLine } from '../src/shell/errorLine.js';

describe('the sign-in refusal line', () => {
  it('names the reason code and nothing else', () => {
    expect(signInRefusedLine('login-missing')).toBe(
      '{"event":"portal.signin_refused","reason":"login-missing"}'
    );
  });

  it('carries a verifier reason as given, which holds no token or claim value', () => {
    expect(signInRefusedLine('organisation is not permitted here')).toBe(
      '{"event":"portal.signin_refused","reason":"organisation is not permitted here"}'
    );
  });
});
