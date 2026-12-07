import { describe, expect, it } from 'vitest';
import { EstateFileError, parseEstate } from '../src/lifecycle/estate.js';

const ESTATE = {
  zones: {
    demoZone: 'demo-zone.example.test',
    platformZone: 'platform-zone.example.test',
    ownedDomains: ['demo-zone.example.test', 'platform-zone.example.test'],
    demoMailDomain: 'demo-mail.example.test',
  },
  image: `ghost:6.55.0-alpine@sha256:${'a'.repeat(64)}`,
  appHostIp: '10.20.1.50',
  uidBase: 30001,
  appPortBase: 9300,
  healthPortBase: 10100,
  dataRoot: '/data',
  spoolRoot: '/var/spool',
  mail: { ceiling: 20, estateCeiling: 500 },
  limits: { membersCap: 50, staffCap: null },
  caps: { cpus: '1.0', cpuShares: 512, pidsLimit: 256, nofile: 4096 },
};

function refusal(text: string): EstateFileError {
  try {
    parseEstate(text);
  } catch (error) {
    expect(error).toBeInstanceOf(EstateFileError);
    return error as EstateFileError;
  }
  throw new Error('expected the estate to be refused');
}

describe('the estate file', () => {
  it('is read as the DemoEstate it holds, caps that are null included', () => {
    expect(parseEstate(JSON.stringify(ESTATE))).toEqual(ESTATE);
  });

  it.each(Object.keys(ESTATE))('refuses an estate without %s, naming it', (key) => {
    const copy: Record<string, unknown> = { ...ESTATE };
    delete copy[key];
    expect(refusal(JSON.stringify(copy)).keys).toEqual([key]);
  });

  it.each([
    ['zones', { ...ESTATE.zones, ownedDomains: 'one' }],
    ['zones', { ...ESTATE.zones, demoZone: '' }],
    ['zones', { ...ESTATE.zones, ownedDomains: [1] }],
    ['uidBase', '30001'],
    ['appPortBase', -1],
    ['healthPortBase', 1.5],
    ['mail', { ceiling: 20 }],
    ['limits', { membersCap: 'many', staffCap: 1 }],
    ['caps', { ...ESTATE.caps, cpus: 1 }],
    ['caps', { ...ESTATE.caps, nofile: '4096' }],
    ['image', 7],
    ['dataRoot', ''],
  ])('refuses a malformed %s', (key, value) => {
    expect(refusal(JSON.stringify({ ...ESTATE, [key]: value })).keys).toEqual([key]);
  });

  it('names every bad key at once', () => {
    expect(
      refusal(JSON.stringify({ ...ESTATE, image: 1, dataRoot: 2, spoolRoot: 3 })).keys
    ).toEqual(['image', 'dataRoot', 'spoolRoot']);
  });

  it.each([
    ['text that is not JSON', 'not json at all'],
    ['an array', '[]'],
    ['null', 'null'],
    ['a string', '"estate"'],
  ])('refuses %s', (_name, text) => {
    expect(refusal(text).keys).toHaveLength(1);
  });

  it('carries no value of the file in its message', () => {
    const error = refusal(JSON.stringify({ ...ESTATE, image: 'IMAGE_MARKER_91c', dataRoot: 4 }));
    expect(error.message).toContain('dataRoot');
    expect(error.message).not.toContain('IMAGE_MARKER_91c');
    expect(error.message).not.toContain('10.20.1.50');
  });
});
