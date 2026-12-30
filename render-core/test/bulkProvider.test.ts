/**
 * `mail.bulkProvider`: whether a paying tenant's newsletters go through the platform's bulk path
 * (`ours`, the default) or through a bulk account the site's owner holds (`customer`). A `customer`
 * site gets none of the three `bulkEmail__*` keys and nothing else changes. Pinned here: the bulk
 * keys go, every other key stays the same as `ours`, absent and `ours` render as before, switching
 * back renders as before, and the refusals. See ../src/mail.md#bulk-provider.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FieldValidationError } from '../src/brand.js';
import type { BulkMailSpec, TenantDescriptor } from '../src/descriptor.js';
import { refuseOwnMailgunBesideBulkKey, tenantEnvironment } from '../src/environment.js';
import { BULK_PROVIDER_VALUES, DEFAULT_BULK_PROVIDER, bulkProviderOf } from '../src/mail.js';
import { secretsEnvPath } from '../src/naming.js';
import { render } from '../src/render.js';
import { uploadLimits } from '../src/runtime.js';
import { TierMismatchError, validate } from '../src/validate.js';
import { TEST_ZONES, demoDescriptor, entryTenantDescriptor, tenantDescriptor } from './fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const golden = (name: string): string => readFileSync(join(here, 'golden', name), 'utf-8');

const BULK: BulkMailSpec = {
  endpoint: 'https://bulk.endpoint.example',
  domain: 'news.entry-co.example',
  credentialRef: 'GHOST_BULK_SUBMISSION_KEY',
};

function withBulkProvider(descriptor: TenantDescriptor, bulkProvider: unknown): TenantDescriptor {
  return {
    ...descriptor,
    mail: { ...descriptor.mail, bulkProvider },
  } as unknown as TenantDescriptor;
}

function withBulk(descriptor: TenantDescriptor, bulk: unknown): TenantDescriptor {
  return { ...descriptor, mail: { ...descriptor.mail, bulk } } as unknown as TenantDescriptor;
}

function withoutBulkProvider(descriptor: TenantDescriptor): TenantDescriptor {
  const { bulkProvider: _bulkProvider, ...mail } = descriptor.mail;
  return { ...descriptor, mail };
}

function envOf(descriptor: TenantDescriptor): Record<string, string | number | boolean> {
  const checked = validate(descriptor, TEST_ZONES);
  return tenantEnvironment(checked, uploadLimits(), secretsEnvPath(checked.slug), TEST_ZONES);
}

function artefactsOf(descriptor: TenantDescriptor): Map<string, string> {
  const rendered = render(validate(descriptor, TEST_ZONES), TEST_ZONES);
  return new Map(rendered.map((artefact) => [artefact.path, artefact.content]));
}

function withoutBulkKeys(
  env: Record<string, string | number | boolean>
): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('bulkEmail__')));
}

function withoutSwitch(
  env: Record<string, string | number | boolean>
): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'mail__ownMailgun'));
}

function refusalOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('bulkProviderOf', () => {
  it('defaults to ours when the descriptor carries no bulkProvider', () => {
    expect(DEFAULT_BULK_PROVIDER).toBe('ours');
    expect(bulkProviderOf({})).toBe('ours');
  });

  it('knows exactly two values', () => {
    expect([...BULK_PROVIDER_VALUES]).toEqual(['ours', 'customer']);
  });

  it.each(BULK_PROVIDER_VALUES)('reads %s', (bulkProvider) => {
    expect(bulkProviderOf({ bulkProvider })).toBe(bulkProvider);
  });
});

describe('a customer site renders no bulkEmail__ key', () => {
  it('has no bulkEmail__ key in its environment, the apiKey reference included', () => {
    const env = envOf(withBulkProvider(entryTenantDescriptor(), 'customer'));
    expect(Object.keys(env).filter((key) => key.startsWith('bulkEmail__'))).toEqual([]);
  });

  it('still names the spool key for the SMTP password on a queue transport', () => {
    const descriptor = withBulkProvider(tenantDescriptor(), 'customer');
    expect(descriptor.transport.kind).toBe('queue');
    expect(String(envOf(descriptor).mail__options__auth__pass)).toContain(
      'GHOST_BULK_EMAIL_API_KEY'
    );
  });
});

describe('a customer site differs from ours only in the bulk keys', () => {
  it.each([
    ['the entry tenant', entryTenantDescriptor],
    ['the tenant fixture', tenantDescriptor],
  ])('%s: every other key and value equals the ours render', (_label, make) => {
    const ours = envOf(withBulkProvider(make(), 'ours'));
    const customer = envOf(withBulkProvider(make(), 'customer'));
    expect(withoutSwitch(withoutBulkKeys(customer))).toEqual(withoutBulkKeys(ours));
  });

  it('the mail__ keys equal the ours render, and there are some', () => {
    const ours = envOf(withBulkProvider(entryTenantDescriptor(), 'ours'));
    const customer = envOf(withBulkProvider(entryTenantDescriptor(), 'customer'));
    const mailKeys = (env: Record<string, string | number | boolean>) =>
      Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('mail__')));
    expect(Object.keys(mailKeys(ours)).length).toBeGreaterThan(0);
    expect(mailKeys(customer)).toEqual({ ...mailKeys(ours), mail__ownMailgun: true });
  });

  it('the ours render really carries the bulk keys this comparison leaves out', () => {
    const ours = envOf(withBulkProvider(entryTenantDescriptor(), 'ours'));
    expect(ours.bulkEmail__mailgun__baseUrl).toBeDefined();
    expect(ours.bulkEmail__mailgun__domain).toBeDefined();
    expect(String(ours.bulkEmail__mailgun__apiKey)).toContain('GHOST_BULK_EMAIL_API_KEY');
  });
});

describe('a customer site turns on the own-Mailgun module and no bulk key', () => {
  it.each([
    ['the entry tenant', entryTenantDescriptor],
    ['the tenant fixture', tenantDescriptor],
  ])('%s: the switch is on, and no bulkEmail__ key is rendered', (_label, make) => {
    const env = envOf(withBulkProvider(make(), 'customer'));
    expect(env.mail__ownMailgun).toBe(true);
    expect(Object.keys(env).filter((key) => key.startsWith('bulkEmail__'))).toEqual([]);
  });

  it('ours and absent render no switch', () => {
    const ours = envOf(withBulkProvider(entryTenantDescriptor(), 'ours'));
    expect(ours.mail__ownMailgun).toBeUndefined();
    expect(envOf(entryTenantDescriptor()).mail__ownMailgun).toBeUndefined();
  });

  it('refuses the switch beside a bulk key, by name, in any order of keys', () => {
    const env = envOf(withBulkProvider(entryTenantDescriptor(), 'customer'));
    const beside = /mail__ownMailgun.*bulkEmail__/;
    const domain = { ...env, bulkEmail__mailgun__domain: 'x' };
    const apiKey = { ...env, bulkEmail__mailgun__apiKey: 'x' };
    expect(() => refuseOwnMailgunBesideBulkKey(domain)).toThrow(beside);
    expect(() => refuseOwnMailgunBesideBulkKey(apiKey)).toThrow(beside);
  });

  it('accepts the switch alone and the ours bulk keys alone', () => {
    const customer = envOf(withBulkProvider(entryTenantDescriptor(), 'customer'));
    const ours = envOf(withBulkProvider(entryTenantDescriptor(), 'ours'));
    expect(() => refuseOwnMailgunBesideBulkKey(customer)).not.toThrow();
    expect(() => refuseOwnMailgunBesideBulkKey(ours)).not.toThrow();
  });
});

describe('absent and ours render exactly as before', () => {
  it('a tenant with ours matches the committed golden', () => {
    const rendered = artefactsOf(withBulkProvider(entryTenantDescriptor(), 'ours'));
    expect(rendered.get('compose.yml')).toBe(golden('entry-tenant.compose.yml'));
    expect(rendered.get('secrets.env')).toBe(golden('entry-tenant.secrets.env'));
  });

  it.each([
    ['a tenant', entryTenantDescriptor],
    ['a demo', demoDescriptor],
  ])('%s: absent and ours give the same artefacts', (_label, make) => {
    expect([...artefactsOf(withoutBulkProvider(make()))]).toEqual([
      ...artefactsOf(withBulkProvider(make(), 'ours')),
    ]);
  });
});

describe('switching back renders exactly the original output', () => {
  it('customer, then ours, equals the absent render', () => {
    const original = artefactsOf(withoutBulkProvider(entryTenantDescriptor()));
    const switched = artefactsOf(
      withBulkProvider(withBulkProvider(entryTenantDescriptor(), 'customer'), 'ours')
    );
    expect([...switched]).toEqual([...original]);
  });
});

describe('validate() -- mail.bulkProvider', () => {
  it.each(BULK_PROVIDER_VALUES)('accepts a tenant whose bulkProvider is %s', (bulkProvider) => {
    expect(() =>
      validate(withBulkProvider(tenantDescriptor(), bulkProvider), TEST_ZONES)
    ).not.toThrow();
  });

  it.each([
    ['an unknown provider', 'mailgun'],
    ['a differently cased value', 'Customer'],
    ['an empty value', ''],
    ['a boolean', true],
    ['an object', { provider: 'customer' }],
  ])('refuses %s as a malformed field', (_label, bulkProvider) => {
    const refusal = refusalOf(() =>
      validate(withBulkProvider(tenantDescriptor(), bulkProvider), TEST_ZONES)
    );
    expect(refusal).toBeInstanceOf(FieldValidationError);
    expect((refusal as FieldValidationError).field).toBe('mail.bulkProvider');
  });

  it('refuses customer on a demo as a tier mismatch, as a demo with a sweego route is', () => {
    const refusal = refusalOf(() =>
      validate(withBulkProvider(demoDescriptor(), 'customer'), TEST_ZONES)
    );
    expect(refusal).toBeInstanceOf(TierMismatchError);
  });

  it('refuses customer together with mail.bulk as a malformed field', () => {
    const descriptor = withBulk(entryTenantDescriptor(), BULK);
    expect(() => validate(withBulkProvider(descriptor, 'ours'), TEST_ZONES)).not.toThrow();
    const refusal = refusalOf(() => validate(withBulkProvider(descriptor, 'customer'), TEST_ZONES));
    expect(refusal).toBeInstanceOf(FieldValidationError);
    expect((refusal as FieldValidationError).field).toBe('mail.bulkProvider');
  });
});
