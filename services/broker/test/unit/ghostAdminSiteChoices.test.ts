import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailAddress, SlotName } from '@branchleft/ghost-platform-render-core';
import { makeTempDir } from '../../src/atomicFile.js';
import { createGhostAdminClient } from '../../src/ghostAdmin/client.js';
import { createAdminKeyStore } from '../../src/ghostAdmin/keyStore.js';
import {
  loopbackGhostTransport,
  type GhostRequest,
  type GhostResponse,
  type GhostTransport,
} from '../../src/ghostAdmin/request.js';
import { parseSiteChoices } from '../../src/ghostAdmin/siteChoices.js';
import { demoDescriptor, TEST_ZONES } from '../helpers/fixtures.js';
import { startFakeGhost, type FakeGhost } from '../helpers/fakeGhost.js';

const SLOT = '0' as SlotName;
const PASSWORD = 'p'.repeat(43);
const OWNER_READER = 'owner-review@example.invalid' as EmailAddress;
const DESCRIPTION = 'A paper for the two villages on the river.';

describe('a trial site opens with the choices its visitor made', () => {
  let ghost: FakeGhost;
  let keyDir: string;

  beforeEach(async () => {
    ghost = await startFakeGhost();
    keyDir = join(await makeTempDir('broker-site-choices-'), 'admin-keys');
  });
  afterEach(async () => {
    await ghost.close();
  });

  function client(transport?: GhostTransport) {
    return createGhostAdminClient({
      keyStore: createAdminKeyStore(keyDir),
      zones: TEST_ZONES,
      readyTimeoutMs: 5_000,
      ownerReader: OWNER_READER,
      sleep: async () => undefined,
      newPassword: () => PASSWORD,
      ...(transport === undefined ? {} : { transport }),
    });
  }
  const baseUrl = () => `http://127.0.0.1:${ghost.port}`;

  it('writes the accent colour and description on the first build', async () => {
    const choices = parseSiteChoices({ accentColour: '#3255a4', description: DESCRIPTION });
    await client().configure(baseUrl(), demoDescriptor(), SLOT, choices);
    expect(ghost.settings.get('accent_color')).toBe('#3255a4');
    expect(ghost.settings.get('description')).toBe(DESCRIPTION);
  });

  it('a site with no choices keeps the defaults: no accent colour, a blank description', async () => {
    await client().configure(baseUrl(), demoDescriptor(), SLOT);
    expect(ghost.settings.get('accent_color')).toBeUndefined();
    expect(ghost.settings.get('description')).toBeNull();
  });

  it('a choice Ghost refuses falls back to the default and never fails the build', async () => {
    const refusesAccent: GhostTransport = async (req: GhostRequest): Promise<GhostResponse> => {
      if (
        req.method === 'PUT' &&
        req.path === '/ghost/api/admin/settings/' &&
        JSON.stringify(req.body).includes('accent_color')
      ) {
        return { status: 422, headers: {}, body: { errors: [{ message: 'refused' }] } };
      }
      return loopbackGhostTransport(req);
    };
    const refused: string[] = [];
    const choices = parseSiteChoices({ accentColour: '#3255a4', description: DESCRIPTION });
    await createGhostAdminClient({
      keyStore: createAdminKeyStore(keyDir),
      zones: TEST_ZONES,
      readyTimeoutMs: 5_000,
      ownerReader: OWNER_READER,
      sleep: async () => undefined,
      newPassword: () => PASSWORD,
      transport: refusesAccent,
      onChoiceRefused: (setting) => refused.push(setting),
    }).configure(baseUrl(), demoDescriptor(), SLOT, choices);
    expect(refused).toEqual(['accent_color']);
    expect(ghost.settings.get('accent_color')).toBeUndefined();
    expect(ghost.settings.get('description')).toBe(DESCRIPTION);
  });

  it('a later configure never overwrites the choices already on the site', async () => {
    await client().configure(
      baseUrl(),
      demoDescriptor(),
      SLOT,
      parseSiteChoices({ description: DESCRIPTION })
    );
    await client().configure(
      baseUrl(),
      demoDescriptor(),
      SLOT,
      parseSiteChoices({ description: 'changed' })
    );
    expect(ghost.settings.get('description')).toBe(DESCRIPTION);
  });

  it('refuses a colour that is not six hex digits, and a description over the limit', () => {
    expect(() => parseSiteChoices({ accentColour: 'red' })).toThrow();
    expect(() => parseSiteChoices({ accentColour: '#ABCDEF' })).toThrow();
    expect(() => parseSiteChoices({ description: 'x'.repeat(501) })).toThrow();
    expect(parseSiteChoices({ accentColour: '#3255a4' })).toEqual({ accentColour: '#3255a4' });
  });
});
