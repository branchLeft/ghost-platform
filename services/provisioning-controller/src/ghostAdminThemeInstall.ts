import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ThemeInstallPort } from './bespokeThemeInstall.js';

/**
 * The Ghost Admin API adapter for `ThemeInstallPort`: uploads one signed theme zip to one site and
 * then activates it, through that site's Admin API. It is the only code that sends theme bytes to a
 * site. It does not decide which site may receive a theme: `installBespokeTheme` asks the ownership
 * guard first, and the site resolver here only says where a tenant's Admin API lives.
 *
 * Each request carries a short-lived JWT signed with the site's Admin API key, the way Ghost's
 * Admin API expects (`kid` is the key id, `aud` is `/admin/`, the secret is hex). The key is passed
 * in by the caller; creating it is not this module's job. No key, token or response body is ever
 * written into an error message.
 */

const UPLOAD_PATH = '/ghost/api/admin/themes/upload/';
const TIMEOUT_MS = 30_000;
const TOKEN_LIFETIME_S = 300;
const ADMIN_KEY = /^([0-9a-f]{1,64}):([0-9a-f]{2,256})$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Where one site's Admin API is reached, and the Admin API key that signs requests to it. */
export interface SiteAdminEndpoint {
  readonly origin: URL;
  readonly adminKey: string;
}

/** Maps a tenant id to its site's Admin API, or `undefined` when the tenant has no site to reach. */
export type SiteAdminResolver = (tenantId: string) => SiteAdminEndpoint | undefined;

export type ThemeInstallFailure =
  | 'no-site'
  | 'bad-origin'
  | 'bad-admin-key'
  | 'upload-refused'
  | 'upload-unexpected-answer'
  | 'name-mismatch'
  | 'activate-refused'
  | 'network';

/** A failed install. The message names the step and the status only, never a key, token or body. */
export class ThemeInstallError extends Error {
  readonly failure: ThemeInstallFailure;
  readonly status: number | undefined;
  constructor(failure: ThemeInstallFailure, status?: number) {
    super(
      status === undefined
        ? `bespoke theme install failed: ${failure}`
        : `bespoke theme install failed: ${failure} (HTTP ${status})`
    );
    this.name = 'ThemeInstallError';
    this.failure = failure;
    this.status = status;
  }
}

/** Ghost's upload answer: the theme's name, which is what the activate call names. */
const UploadAnswer = z.object({
  themes: z.array(z.object({ name: z.string().min(1) })).length(1),
});

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** Builds the Admin API JWT for `adminKey` ("id:hexsecret") at `nowSeconds`. */
export function adminToken(adminKey: string, nowSeconds: number): string {
  const match = ADMIN_KEY.exec(adminKey);
  if (match === null) {
    throw new ThemeInstallError('bad-admin-key');
  }
  const [, keyId, secretHex] = match as unknown as [string, string, string];
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: keyId }));
  const payload = base64url(
    JSON.stringify({ iat: nowSeconds, exp: nowSeconds + TOKEN_LIFETIME_S, aud: '/admin/' })
  );
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', Buffer.from(secretHex, 'hex')).update(signingInput);
  return `${signingInput}.${signature.digest('base64url')}`;
}

/** An origin is https, or plain http only for a loopback address (a local test site). */
function checkedOrigin(origin: URL): URL {
  const loopback = LOOPBACK.has(origin.hostname);
  const secure = origin.protocol === 'https:';
  const local = origin.protocol === 'http:' && loopback;
  if (!(secure || local) || origin.username !== '' || origin.password !== '') {
    throw new ThemeInstallError('bad-origin');
  }
  return origin;
}

export interface GhostAdminThemeInstallOptions {
  readonly resolve: SiteAdminResolver;
  /** Seconds since the epoch, for the token's `iat`. Defaults to the clock. */
  readonly nowSeconds?: () => number;
}

export class GhostAdminThemeInstall implements ThemeInstallPort {
  private readonly resolve: SiteAdminResolver;
  private readonly nowSeconds: () => number;

  constructor(options: GhostAdminThemeInstallOptions) {
    this.resolve = options.resolve;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Uploads `signedZip` to the site of `targetTenantId`, then activates it. The theme's name on the
   * site must equal `themeId`; otherwise nothing is activated. Throws `ThemeInstallError`.
   */
  async uploadTheme(targetTenantId: string, themeId: string, signedZip: Uint8Array): Promise<void> {
    const site = this.resolve(targetTenantId);
    if (site === undefined) {
      throw new ThemeInstallError('no-site');
    }
    const origin = checkedOrigin(site.origin);
    const token = adminToken(site.adminKey, this.nowSeconds());
    const headers = { Authorization: `Ghost ${token}`, Accept: 'application/json' };

    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(signedZip)], { type: 'application/zip' }),
      `${themeId}.zip`
    );
    const uploaded = await send(
      new URL(UPLOAD_PATH, origin),
      { method: 'POST', headers, body: form },
      'upload-refused'
    );
    const answer = UploadAnswer.safeParse(await readJson(uploaded));
    if (!answer.success) {
      throw new ThemeInstallError('upload-unexpected-answer');
    }
    const name = answer.data.themes[0]?.name ?? '';
    if (name !== themeId) {
      throw new ThemeInstallError('name-mismatch');
    }

    const activatePath = `/ghost/api/admin/themes/${encodeURIComponent(name)}/activate/`;
    await send(new URL(activatePath, origin), { method: 'PUT', headers }, 'activate-refused');
  }
}

async function send(
  url: URL,
  init: Parameters<typeof fetch>[1],
  refusal: ThemeInstallFailure
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ThemeInstallError('network');
  }
  if (!response.ok) {
    throw new ThemeInstallError(refusal, response.status);
  }
  return response;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new ThemeInstallError('upload-unexpected-answer');
  }
}
