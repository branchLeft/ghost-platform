import { describe, expect, it } from 'vitest';
import { singleRecipientEnvelope } from '../../src/singleRecipient.js';

describe('singleRecipientEnvelope', () => {
  it('names the one sender and the one checked recipient, as an address object', () => {
    const envelope = singleRecipientEnvelope('slot@demo.example', 'prospect@example.com');
    expect(envelope.from).toBe('slot@demo.example');
    expect(envelope.to).toEqual({ name: '', address: 'prospect@example.com' });
  });

  it('takes a recipient list whole, so it cannot widen into several recipients', () => {
    const envelope = singleRecipientEnvelope(
      'slot@demo.example',
      'prospect@example.com,other@example.org'
    );
    expect(envelope.to).toEqual({ name: '', address: 'prospect@example.com,other@example.org' });
  });
});
