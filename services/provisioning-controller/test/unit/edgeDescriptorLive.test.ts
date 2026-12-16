import { describe, expect, it } from 'vitest';
import { edgeDescriptorOf, type EntryClaim } from '../../src/index.js';

const CLAIM: EntryClaim = { uid: 30001, portA: 40000, portB: 40001, portHealth: 41000 };
const HOSTNAME = 'acme.example.test';
const build = (live: 'a' | 'b') =>
  edgeDescriptorOf('acme', HOSTNAME, CLAIM, '10.0.0.5', 'example.test', live);

describe('edgeDescriptorOf live colour', () => {
  it('writes live a when the name serves from colour a', () => {
    const d = build('a');
    expect(d.live).toBe('a');
    expect(d.ports).toEqual({ a: 40000, b: 40001, health: 41000 });
  });

  it('writes live b when the name serves from colour b, and keeps both ports', () => {
    const d = build('b');
    expect(d.live).toBe('b');
    expect(d.ports).toEqual({ a: 40000, b: 40001, health: 41000 });
    expect(d.hostname).toEqual({ kind: 'ours', sub: 'acme', gated: false });
  });
});
