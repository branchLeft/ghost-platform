import { existsSync, readFileSync, readdirSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SlotName, ZoneConfig } from '@branchleft/ghost-platform-render-core';
import {
  DEFAULT_APP_PORT_BASE,
  DEFAULT_HEALTH_PORT_BASE,
  DEFAULT_UID_BASE,
} from '../../src/config.js';
import { buildDemoDescriptor, type DemoEstate } from '../../src/controlPlaneDemoDescriptor.js';
import rendererPlugin from '../../src/plugins/renderCorePlugin.js';
import { renderSlot0Descriptor } from '../../src/slot0Descriptor.js';

/**
 * The compose.yml and image.env the broker writes for every demo slot, pinned
 * byte for byte to demo-host/provision/slot-files.golden/. A change to the
 * renderer that moves either file fails here until the fixtures are rewritten.
 *
 * To rewrite them after an intended change, from services/broker:
 *   SLOT_FILES_REWRITE=1 vitest run test/unit/slotFilesGolden.test.ts
 * then review the diff of the fixture directory and run the test again without the variable.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN_ROOT = join(HERE, '../../../../demo-host/provision/slot-files.golden');
const REWRITE = process.env.SLOT_FILES_REWRITE === '1';

const DEMO_SLOTS: readonly SlotName[] = ['0', '1', '2', '3', '4', '5', '6'] as SlotName[];
const DEMO_DIRS = DEMO_SLOTS.map((slot) => `demo-${slot}`);
const SLOT0_DIR = 'slot-0';
const EXPECTED_DIRS = [...DEMO_DIRS, SLOT0_DIR].sort();
const EXPECTED_FILES = ['compose.yml', 'image.env'];

// The public demo estate, as the broker's shipped env template names it.
const ZONES: ZoneConfig = {
  demoZone: 'trypublicpress.co.uk',
  platformZone: 'sites.publicpress.co.uk',
  ownedDomains: ['trypublicpress.co.uk', 'publicpress.co.uk'],
  demoMailDomain: 'trypublicpress.co.uk',
};
const ENV: Record<string, string> = {
  BROKER_DEMO_ZONE: ZONES.demoZone,
  BROKER_PLATFORM_ZONE: ZONES.platformZone,
  BROKER_OWNED_DOMAINS: ZONES.ownedDomains.join(','),
  BROKER_DEMO_MAIL_DOMAIN: ZONES.demoMailDomain,
  // The machine's hop group, as the broker env template names it (render-core 0.13.0
  // requires verdictHopGid on every render). Demo files do not render it, so the goldens hold.
  BROKER_VERDICT_HOP_GID: '31200',
};
const DIGEST = 'a'.repeat(64);
const OWNER = 'owner@example.com';
const LABEL = 'k7mvalebrightq2w3e4r5';
const HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA';
const EXPIRES_AT = '2027-01-31T00:00:00.000Z';

const ESTATE: DemoEstate = {
  zones: ZONES,
  image: `ghcr.io/branchleft/ghost-tenant@sha256:${DIGEST}`,
  appHostIp: '10.20.1.50',
  uidBase: DEFAULT_UID_BASE,
  appPortBase: DEFAULT_APP_PORT_BASE,
  healthPortBase: DEFAULT_HEALTH_PORT_BASE,
  dataRoot: '/data',
  spoolRoot: '/var/spool',
  mail: { ceiling: 20, estateCeiling: 500 },
  limits: { membersCap: 50, staffCap: 1 },
  caps: { cpus: '1.0', cpuShares: 512, pidsLimit: 256, nofile: 4096 },
};

// The same estate with no member or staff cap, as the control plane's estate
// config ships it. A trial slot rendered from it has neither cap key.
const ESTATE_UNCAPPED: DemoEstate = { ...ESTATE, limits: { membersCap: null, staffCap: null } };
const UNCAPPED_ROOT = join(HERE, '../../../../demo-host/provision/slot-files.uncapped');
const UNCAPPED_DIR = 'demo-1';

/** The two artefacts this test pins, rendered for one directory name. */
async function renderFor(
  dir: string,
  estate: DemoEstate = ESTATE
): Promise<Record<string, string>> {
  const descriptor =
    dir === SLOT0_DIR
      ? renderSlot0Descriptor({
          imageDigest: `sha256:${DIGEST}`,
          appHostIp: ESTATE.appHostIp,
          ownerEmail: OWNER,
          gateArgon2idHash: HASH,
          expiresAt: EXPIRES_AT,
          zones: ZONES,
        })
      : buildDemoDescriptor(
          {
            slot: dir.slice('demo-'.length) as SlotName,
            label: LABEL,
            ownerEmail: OWNER,
            expiresAt: new Date(EXPIRES_AT),
            argon2idHash: HASH,
          },
          estate
        );
  const artefacts = await rendererPlugin.render(descriptor);
  const out: Record<string, string> = {};
  for (const name of EXPECTED_FILES) {
    const found = artefacts.find((a) => a.path === name);
    if (found === undefined) throw new Error(`the renderer wrote no ${name} for ${dir}`);
    out[name] = found.content;
  }
  return out;
}

function goldenPath(dir: string, name: string): string {
  const path = join(GOLDEN_ROOT, dir, name);
  if (!existsSync(path)) throw new Error(`missing golden fixture ${dir}/${name}`);
  return path;
}

const saved = new Map<string, string | undefined>();

beforeAll(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  if (REWRITE) {
    rmSync(GOLDEN_ROOT, { recursive: true, force: true });
    for (const dir of EXPECTED_DIRS) {
      const rendered = await renderFor(dir);
      mkdirSync(join(GOLDEN_ROOT, dir), { recursive: true });
      for (const name of EXPECTED_FILES) {
        writeFileSync(join(GOLDEN_ROOT, dir, name), rendered[name] ?? '');
      }
    }
    const uncapped = await renderFor(UNCAPPED_DIR, ESTATE_UNCAPPED);
    rmSync(UNCAPPED_ROOT, { recursive: true, force: true });
    mkdirSync(join(UNCAPPED_ROOT, UNCAPPED_DIR), { recursive: true });
    writeFileSync(join(UNCAPPED_ROOT, UNCAPPED_DIR, 'compose.yml'), uncapped['compose.yml'] ?? '');
  }
});

afterAll(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('the demo slot files, pinned to demo-host/provision/slot-files.golden', () => {
  it('the fixture root holds exactly the directories the broker writes, no more', () => {
    expect(readdirSync(GOLDEN_ROOT).sort()).toEqual(EXPECTED_DIRS);
  });

  it.each(EXPECTED_DIRS)('%s holds exactly compose.yml and image.env', (dir) => {
    expect(readdirSync(join(GOLDEN_ROOT, dir)).sort()).toEqual(EXPECTED_FILES);
  });

  it.each(DEMO_DIRS)('%s renders the golden compose.yml and image.env', async (dir) => {
    const rendered = await renderFor(dir);
    for (const name of EXPECTED_FILES) {
      expect(rendered[name], `${dir}/${name}`).toBe(readFileSync(goldenPath(dir, name), 'utf8'));
    }
  });

  it('a trial slot on an estate with no caps renders the uncapped fixture, with neither cap key', async () => {
    const rendered = await renderFor(UNCAPPED_DIR, ESTATE_UNCAPPED);
    const pinned = readFileSync(join(UNCAPPED_ROOT, UNCAPPED_DIR, 'compose.yml'), 'utf8');
    expect(rendered['compose.yml']).toBe(pinned);
    expect(pinned).not.toContain('hostSettings__limits__members__max');
    expect(pinned).not.toContain('hostSettings__limits__staff__max');
  });

  it('slot-0 renders the same compose.yml and image.env as the fixture', async () => {
    const rendered = await renderFor(SLOT0_DIR);
    for (const name of EXPECTED_FILES) {
      expect(rendered[name], `${SLOT0_DIR}/${name}`).toBe(
        readFileSync(goldenPath(SLOT0_DIR, name), 'utf8')
      );
    }
  });
});
