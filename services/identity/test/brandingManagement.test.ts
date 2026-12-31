import { describe, expect, it } from 'vitest';
import {
  MAX_ASSET_BYTES,
  LabelPolicyUnchangedError,
  managementClient,
  ZitadelApiError,
  ZitadelShapeError,
  ZitadelTimeoutError,
} from '../src/management.js';
import type { FetchLike } from '../src/management.js';

const TOKEN = 'T0KEN-VALUE';
const BODY_SECRET = 'BODY-SECRET-TEXT';

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that records each call and answers with `answer`. */
function harness(
  answer: (seen: Seen) => { status?: number; json?: unknown; bytes?: Uint8Array } = () => ({
    json: {},
  })
) {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    const record: Seen = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
    };
    seen.push(record);
    const { status = 200, json = {}, bytes = new Uint8Array() } = answer(record);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => json,
      arrayBuffer: async () => bytes.slice().buffer,
    };
  };
  const client = managementClient({ baseUrl: 'http://zitadel.test/', token: () => TOKEN, fetch });
  return { client, seen };
}

describe('branding upload', () => {
  it('posts the file as multipart to the instance logo path, with the token and no JSON type', async () => {
    const { client, seen } = harness();
    await client.uploadLabelAsset('logo', new Uint8Array([60, 115]), 'image/svg+xml');
    const call = seen[0]!;
    expect(call.url).toBe('http://zitadel.test/assets/v1/instance/policy/label/logo');
    expect(call.method).toBe('POST');
    expect(call.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(call.headers['content-type']).toBeUndefined();
    expect(call.body).toBeInstanceOf(FormData);
    const file = (call.body as FormData).get('file');
    expect(file).toBeInstanceOf(Blob);
    expect((file as Blob).type).toBe('image/svg+xml');
    expect((file as Blob).size).toBe(2);
  });

  it('uploads the font to the instance font path', async () => {
    const { client, seen } = harness();
    await client.uploadLabelAsset('font', new Uint8Array([1]), 'font/woff2');
    expect(seen[0]?.url).toBe('http://zitadel.test/assets/v1/instance/policy/label/font');
  });

  it('reports a refusal with the status and path only: no body, no token', async () => {
    const { client } = harness(() => ({
      status: 400,
      json: { message: BODY_SECRET, token: TOKEN },
    }));
    const error = await client
      .uploadLabelAsset('logo', new Uint8Array([1]), 'image/svg+xml')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZitadelApiError);
    expect((error as ZitadelApiError).status).toBe(400);
    expect((error as ZitadelApiError).path).toBe('/assets/v1/instance/policy/label/logo');
    expect(String(error)).not.toContain(BODY_SECRET);
    expect(String(error)).not.toContain(TOKEN);
  });

  it('is bounded in time like every other call', async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const client = managementClient({
      baseUrl: 'http://zitadel.test',
      token: () => TOKEN,
      fetch,
      timeoutMs: 20,
    });
    await expect(
      client.uploadLabelAsset('font', new Uint8Array([1]), 'font/woff2')
    ).rejects.toBeInstanceOf(ZitadelTimeoutError);
  });
});

describe('branding read', () => {
  it('reads the served bytes from the configured origin, anonymously', async () => {
    const { client, seen } = harness(() => ({ bytes: new Uint8Array([7, 8]) }));
    const bytes = await client.readLabelAsset(
      'https://other.example.test/assets/v1/123/policy/label/logo-9'
    );
    expect(Array.from(bytes ?? [])).toEqual([7, 8]);
    expect(seen[0]?.url).toBe('http://zitadel.test/assets/v1/123/policy/label/logo-9');
    expect(seen[0]?.headers['authorization']).toBeUndefined();
  });

  it('sends nothing for an empty URL', async () => {
    const { client, seen } = harness();
    expect(await client.readLabelAsset('')).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('refuses a URL outside the assets prefix without asking anything', async () => {
    const { client, seen } = harness();
    await expect(
      client.readLabelAsset('https://x.example.test/admin/v1/smtp')
    ).rejects.toBeInstanceOf(ZitadelShapeError);
    expect(seen).toHaveLength(0);
  });

  it('refuses an asset larger than the limit', async () => {
    const { client } = harness(() => ({ bytes: new Uint8Array(MAX_ASSET_BYTES + 1) }));
    await expect(
      client.readLabelAsset('https://x.example.test/assets/v1/1/policy/label/logo-2')
    ).rejects.toBeInstanceOf(ZitadelShapeError);
  });
});

describe('branding policy calls', () => {
  it('reads the active policy, not the draft', async () => {
    const { client, seen } = harness(() => ({
      json: {
        policy: {
          primaryColor: '#3255a4',
          disableWatermark: true,
          themeMode: 'THEME_MODE_LIGHT',
          logoUrl: 'https://x/assets/v1/1/policy/label/logo-2',
        },
      },
    }));
    const policy = await client.getActiveLabelPolicy();
    expect(seen[0]?.url).toBe('http://zitadel.test/admin/v1/policies/label');
    expect(seen[0]?.method).toBe('GET');
    expect(policy.primaryColor).toBe('#3255a4');
    expect(policy.disableWatermark).toBe(true);
    expect(policy.fontUrl).toBe('');
  });

  it('writes the draft with PUT and activates with POST', async () => {
    const { client, seen } = harness();
    await client.updateLabelPolicy({
      primaryColor: '#3255a4',
      warnColor: 'w',
      backgroundColor: '#fafaf7',
      fontColor: '#000000',
      primaryColorDark: 'a',
      backgroundColorDark: 'b',
      warnColorDark: 'c',
      fontColorDark: 'd',
      hideLoginNameSuffix: false,
      disableWatermark: true,
      themeMode: 'THEME_MODE_LIGHT',
    });
    await client.activateLabelPolicy();
    expect(seen[0]).toMatchObject({
      method: 'PUT',
      url: 'http://zitadel.test/admin/v1/policies/label',
    });
    expect(seen[1]).toMatchObject({
      method: 'POST',
      url: 'http://zitadel.test/admin/v1/policies/label/_activate',
    });
  });
});

describe('label policy write refused as unchanged', () => {
  it('maps the NotChanged refusal to LabelPolicyUnchangedError, and any other refusal stays generic', async () => {
    // The body as Zitadel v4.23.2 sends it: the i18n key is translated, the id is kept.
    const unchanged = harness(() => ({
      status: 400,
      json: { message: 'Default Private Label Policy has not been changed (INSTANCE-28fHe)' },
    }));
    await expect(
      unchanged.client.updateLabelPolicy({
        primaryColor: '#3255a4',
        warnColor: '#cd3d56',
        backgroundColor: '#fafaf7',
        fontColor: '#000000',
        primaryColorDark: '#2073c4',
        backgroundColorDark: '#121212',
        warnColorDark: '#ff3b5b',
        fontColorDark: '#ffffff',
        hideLoginNameSuffix: false,
        disableWatermark: true,
        themeMode: 'THEME_MODE_LIGHT',
      })
    ).rejects.toBeInstanceOf(LabelPolicyUnchangedError);
    const other = harness(() => ({ status: 400, json: { message: 'bad colour' } }));
    const error = await other.client
      .updateLabelPolicy({} as never)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZitadelApiError);
    expect(error).not.toBeInstanceOf(LabelPolicyUnchangedError);
  });
});
