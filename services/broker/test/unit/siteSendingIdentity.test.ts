import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { zSendingIdentitySpec } from '../../src/generated/zod.gen.js';

const OPENAPI_PATH = fileURLToPath(new URL('../../openapi.yaml', import.meta.url));

interface SchemaArm {
  readonly required?: readonly string[];
  readonly properties?: Record<string, { readonly enum?: readonly string[] }>;
  readonly additionalProperties?: unknown;
}

interface OpenApiDocument {
  readonly components: {
    readonly schemas: { readonly SendingIdentitySpec: { readonly oneOf: SchemaArm[] } };
  };
}

describe('the site sending identity, {kind: "site", slug}', () => {
  it('accepts a valid site descriptor identity', () => {
    const result = zSendingIdentitySpec.safeParse({ kind: 'site', slug: 'acme-news' });
    expect(result.success).toBe(true);
  });

  it('refuses a site identity with no slug', () => {
    const result = zSendingIdentitySpec.safeParse({ kind: 'site' });
    expect(result.success).toBe(false);
  });

  it('refuses a dotted slug, so a site cannot send from a domain name', () => {
    const result = zSendingIdentitySpec.safeParse({ kind: 'site', slug: 'example.org' });
    expect(result.success).toBe(false);
  });

  it('refuses an @ in the slug', () => {
    const result = zSendingIdentitySpec.safeParse({ kind: 'site', slug: 'acme@example' });
    expect(result.success).toBe(false);
  });

  it('refuses a 64-character slug, one past the descriptor limit', () => {
    const result = zSendingIdentitySpec.safeParse({ kind: 'site', slug: 'a'.repeat(64) });
    expect(result.success).toBe(false);
  });

  it('declares its arm closed in the spec: exactly kind and slug, no additional properties', async () => {
    // The generated zod schema strips unknown keys rather than refusing them, so
    // the extra-field refusal is pinned here, on the spec the schema is built from.
    const doc = parse(await readFile(OPENAPI_PATH, 'utf8')) as OpenApiDocument;
    const arm = doc.components.schemas.SendingIdentitySpec.oneOf.find(
      (candidate) => candidate.properties?.kind?.enum?.includes('site') === true
    );
    expect(arm).toBeDefined();
    expect(arm?.required).toEqual(['kind', 'slug']);
    expect(arm?.additionalProperties).toBe(false);
  });
});
