/**
 * The own-origin widget keys: what `tenantEnvironment()` renders for them, that
 * the list is the one `widgets/pins.json` pins, and that `render()` carries the
 * option through to `compose.yml` alone. See environment.md#widget-origin.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  OWN_ORIGIN_WIDGETS,
  WIDGET_ASSET_PATH_PREFIX,
  tenantEnvironment,
} from '../src/environment.js';
import { secretsEnvPath } from '../src/naming.js';
import { render } from '../src/render.js';
import { uploadLimits } from '../src/runtime.js';
import { validate } from '../src/validate.js';
import {
  TEST_ZONES,
  demoDescriptor,
  entryTenantDescriptor,
  professionalTenantDescriptor,
} from './fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));

interface PinRow {
  readonly envVar: string;
  readonly servedPath: string;
}

function pinnedRows(): readonly PinRow[] {
  const pins = JSON.parse(
    readFileSync(join(here, '..', '..', 'widgets', 'pins.json'), 'utf-8')
  ) as {
    bundles: PinRow[];
  };
  return pins.bundles;
}

const LIMITS = uploadLimits();
const fixtures = [
  ['demo', demoDescriptor],
  ['entry tenant', entryTenantDescriptor],
  ['professional tenant', professionalTenantDescriptor],
] as const;

function environmentOf(
  fixture: (typeof fixtures)[number][1],
  widgets?: 'cdn' | 'own-origin',
  blockThirdPartyIntegrations?: boolean
): Record<string, string | number | boolean> {
  const descriptor = validate(fixture(), TEST_ZONES);
  return tenantEnvironment(
    descriptor,
    LIMITS,
    secretsEnvPath(descriptor.slug),
    TEST_ZONES,
    widgets,
    blockThirdPartyIntegrations
  );
}

const INTEGRATION_KEYS = [
  'hostSettings__settingsOverrides__firstpromoter',
  'hostSettings__settingsOverrides__transistor',
];

describe('own-origin widgets — tenantEnvironment()', () => {
  it.each(fixtures)('renders no widget key by default, for a %s', (_label, fixture) => {
    const env = environmentOf(fixture);
    for (const key of Object.keys(OWN_ORIGIN_WIDGETS)) {
      expect(env).not.toHaveProperty(key);
    }
    expect(environmentOf(fixture, 'cdn')).toEqual(env);
  });

  it.each(fixtures)('renders all seven keys on the site origin, for a %s', (_label, fixture) => {
    const env = environmentOf(fixture, 'own-origin');
    const siteUrl = String(env.url);
    const widgetKeys = Object.keys(env).filter((key) => key in OWN_ORIGIN_WIDGETS);
    expect(widgetKeys).toHaveLength(7);
    for (const key of widgetKeys) {
      const value = String(env[key]);
      expect(value.startsWith(`${siteUrl}${WIDGET_ASSET_PATH_PREFIX}/`)).toBe(true);
      expect(new URL(value).origin).toBe(new URL(siteUrl).origin);
    }
  });

  it('changes nothing but the seven widget keys, the Sentry switch and the two integration overrides', () => {
    const plain = environmentOf(entryTenantDescriptor);
    const own = environmentOf(entryTenantDescriptor, 'own-origin');
    const added = Object.keys(own).filter((key) => !(key in plain));
    expect(added.sort()).toEqual(
      [...Object.keys(OWN_ORIGIN_WIDGETS), 'client_sentry__disabled', ...INTEGRATION_KEYS].sort()
    );
    expect(own.client_sentry__disabled).toBe(true);
    for (const key of INTEGRATION_KEYS) {
      expect(own[key]).toBe(false);
    }
    expect(plain).not.toHaveProperty('client_sentry__disabled');
    for (const key of Object.keys(plain)) {
      expect(own[key]).toBe(plain[key]);
    }
  });

  it('leaves FirstPromoter and Transistor to the tenant when blockThirdPartyIntegrations is false', () => {
    const open = environmentOf(entryTenantDescriptor, 'own-origin', false);
    for (const key of INTEGRATION_KEYS) {
      expect(open).not.toHaveProperty(key);
    }
    expect(open.portal__url).toBeDefined();
  });

  it('renders no integration override without own-origin, whatever the option says', () => {
    const plain = environmentOf(entryTenantDescriptor);
    expect(environmentOf(entryTenantDescriptor, 'cdn', true)).toEqual(plain);
    expect(environmentOf(entryTenantDescriptor, undefined, true)).toEqual(plain);
  });

  it('does not double the slash when the site URL ends in one', () => {
    const descriptor = validate(entryTenantDescriptor(), TEST_ZONES);
    const env = tenantEnvironment(
      { ...descriptor, siteUrl: `${descriptor.siteUrl}/` as typeof descriptor.siteUrl },
      LIMITS,
      secretsEnvPath(descriptor.slug),
      TEST_ZONES,
      'own-origin'
    );
    expect(env.portal__url).toBe(`${descriptor.siteUrl}/bl-assets/portal.min.js`);
  });

  it('strips a long run of trailing slashes in one pass', () => {
    const descriptor = validate(entryTenantDescriptor(), TEST_ZONES);
    const started = Date.now();
    const env = tenantEnvironment(
      {
        ...descriptor,
        siteUrl: `${descriptor.siteUrl}${'/'.repeat(200000)}` as typeof descriptor.siteUrl,
      },
      LIMITS,
      secretsEnvPath(descriptor.slug),
      TEST_ZONES,
      'own-origin'
    );
    expect(env.portal__url).toBe(`${descriptor.siteUrl}/bl-assets/portal.min.js`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('own-origin widgets — the pins', () => {
  it('names the same seven keys and files as widgets/pins.json', () => {
    const rows = pinnedRows();
    expect(rows).toHaveLength(7);
    const fromPins: Record<string, string> = {};
    for (const row of rows) {
      fromPins[row.envVar] = row.servedPath;
    }
    const fromRenderer: Record<string, string> = {};
    for (const [key, file] of Object.entries(OWN_ORIGIN_WIDGETS)) {
      fromRenderer[key] = `${WIDGET_ASSET_PATH_PREFIX}/${file}`;
    }
    expect(fromRenderer).toEqual(fromPins);
  });
});

describe('own-origin widgets — render()', () => {
  it.each(fixtures)('with no option renders %s byte-identically to before', (_label, fixture) => {
    const descriptor = validate(fixture(), TEST_ZONES);
    const plain = render(descriptor, TEST_ZONES);
    expect(render(descriptor, TEST_ZONES, undefined, { widgets: 'cdn' })).toEqual(plain);
    expect(render(descriptor, TEST_ZONES, undefined, { widgets: undefined })).toEqual(plain);
  });

  it.each(fixtures)('with own-origin changes compose.yml only, for a %s', (_label, fixture) => {
    const descriptor = validate(fixture(), TEST_ZONES);
    const plain = render(descriptor, TEST_ZONES);
    const own = render(descriptor, TEST_ZONES, undefined, { widgets: 'own-origin' });
    expect(own.map((a) => a.path)).toEqual(plain.map((a) => a.path));
    for (let i = 0; i < plain.length; i += 1) {
      if (plain[i]!.path === 'compose.yml') {
        expect(own[i]!.content).not.toBe(plain[i]!.content);
        // Both colours carry the keys.
        expect(own[i]!.content.match(/portal__url:/g)).toHaveLength(2);
      } else {
        expect(own[i]).toEqual(plain[i]);
      }
    }
  });

  it('pins the own-origin entry tenant compose.yml to a golden', () => {
    const descriptor = validate(entryTenantDescriptor(), TEST_ZONES);
    const own = render(descriptor, TEST_ZONES, undefined, { widgets: 'own-origin' })[0]!.content;
    const golden = readFileSync(
      join(here, 'golden', 'entry-tenant.compose.own-origin-widgets.yml'),
      'utf-8'
    );
    expect(own).toBe(golden);
  });
});

describe('the customer policy needs own-origin widgets', () => {
  it('refuses a customer-policy stack on cdn widgets, and on no widget setting', () => {
    const descriptor = validate(demoDescriptor(), TEST_ZONES);
    expect(() => render(descriptor, TEST_ZONES, undefined, { customerPolicy: true })).toThrow(
      /own-origin/
    );
    expect(() =>
      render(descriptor, TEST_ZONES, undefined, { customerPolicy: true, widgets: 'cdn' })
    ).toThrow(/own-origin/);
  });

  it('renders a customer-policy stack on own-origin widgets', () => {
    expect(() =>
      render(validate(demoDescriptor(), TEST_ZONES), TEST_ZONES, undefined, {
        customerPolicy: true,
        widgets: 'own-origin',
      })
    ).not.toThrow();
  });
});
