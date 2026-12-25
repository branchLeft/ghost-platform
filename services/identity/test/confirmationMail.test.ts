import { describe, expect, it } from 'vitest';
import { confirmationCodeFrom } from '../test-local/confirmationMail.js';

describe('confirmationCodeFrom', () => {
  it('reads the code from the query of a confirmation link', () => {
    const body = 'Verify your address: https://id.test/ui/verify?userID=42&code=AbC_123-x here';
    expect(confirmationCodeFrom(body)).toBe('AbC_123-x');
  });

  it('reads a typed six-digit code when there is no link', () => {
    expect(confirmationCodeFrom('Your code is 492817. It expires soon.')).toBe('492817');
  });

  it('takes no digits from a longer number', () => {
    expect(confirmationCodeFrom('Order 1234567 is not a code')).toBeUndefined();
  });

  it('is undefined for a mail with no code in it', () => {
    expect(confirmationCodeFrom('Welcome aboard.')).toBeUndefined();
  });
});
