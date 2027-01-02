/**
 * The `AdminApiClient` the broker runs in production: on a site's first
 * build it creates the owner account, keeps only that owner's staff access
 * token, and applies the settings with it; every later configure uses the
 * stored token. See client.md#ghostadminclient.
 */
import { randomBytes } from 'node:crypto';
import {
  renderSettings,
  type EmailAddress,
  type SlotName,
  type TenantDescriptor,
  type ZoneConfig,
} from '@branchleft/ghost-platform-render-core';
import type { AdminApiClient } from '../adminApi.js';
import { assertOwnerDueDiligenceEmail } from '../ownerDueDiligence.js';
import { isAdminApiKey, type AdminKeyStore } from './keyStore.js';
import { loopbackGhostTransport, type GhostResponse, type GhostTransport } from './request.js';
import { adminApiToken } from './token.js';
import type { SiteChoices } from './siteChoices.js';

export const OWNER_NAME_PLACEHOLDER = 'ALL_CAPS_PLACEHOLDER_OWNER_NAME';
export const SITE_TITLE_PLACEHOLDER = 'ALL_CAPS_PLACEHOLDER_SITE_TITLE';
// The owner's approved wording. The paid path (adapters/sso/scripts/provision-owner.mjs)
// holds the same two strings; a test there compares them, so the two cannot drift.
export const ABOUT_PAGE_TITLE = 'About';
export const ABOUT_PAGE_BODY = 'This site is new. This page has not been written yet.';

// The same strings and fixture slugs as the paid path (provision-owner.mjs).
const FIXTURE_POST_SLUG = 'coming-soon';
const ABOUT_PAGE_SLUG = 'about';

const ADMIN = '/ghost/api/admin';
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 500;

/** The stored token is gone or Ghost no longer accepts it; the caller must not proceed. */
export class AdminAccessLostError extends Error {
  constructor(slot: string, why: string) {
    super(
      `slot "${slot}": ${why}; the site's settings were not re-applied, so this change is ` +
        'refused and the demo stays as it was'
    );
    this.name = 'AdminAccessLostError';
  }
}

export interface GhostAdminClientOptions {
  readonly keyStore: AdminKeyStore;
  readonly zones: Pick<ZoneConfig, 'demoMailDomain'>;
  readonly readyTimeoutMs: number;
  /**
   * The platform owner, added to every demo as a reader (a Ghost member, never
   * staff). Required: a client built without it refuses to be built.
   */
  readonly ownerReader: EmailAddress;
  readonly transport?: GhostTransport;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newPassword?: () => string;
  /**
   * Called with the setting's name only (never its value) when Ghost refuses a
   * visitor's choice on a first build. The build carries on with the default.
   */
  readonly onChoiceRefused?: (setting: string) => void;
}

interface Target {
  readonly port: number;
  readonly siteHost: string;
}

function describe(res: GhostResponse): string {
  const body = res.body as { errors?: { message?: string }[] } | undefined;
  const message = body?.errors?.[0]?.message;
  return message ? `${res.status} (${message})` : String(res.status);
}

function expectStatus(res: GhostResponse, status: number, step: string): void {
  if (res.status !== status) {
    throw new Error(`Ghost refused ${step}: ${describe(res)}`);
  }
}

function sessionCookie(res: GhostResponse): string {
  const cookies = (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0] ?? '');
  const session = cookies.filter((c) => c.startsWith('ghost-admin-api-session='));
  if (session.length !== 1) throw new Error('Ghost set no admin session cookie');
  return session[0] as string;
}

/** The same refusal `applySettings` makes: a 401 or 403 from Ghost is a lost token. */
function refuseIfAccessLost(res: GhostResponse, slot: SlotName, step: string): void {
  if (res.status === 401 || res.status === 403) {
    throw new AdminAccessLostError(slot, `Ghost refused ${step} (${describe(res)})`);
  }
}

/** The About page body as Lexical: one paragraph, as the paid path writes it. */
function aboutLexical(): string {
  const text = {
    detail: 0,
    format: 0,
    mode: 'normal',
    style: '',
    text: ABOUT_PAGE_BODY,
    type: 'text',
    version: 1,
  };
  const paragraph = {
    children: [text],
    direction: 'ltr',
    format: '',
    indent: 0,
    type: 'paragraph',
    version: 1,
  };
  return JSON.stringify({
    root: {
      children: [paragraph],
      direction: 'ltr',
      format: '',
      indent: 0,
      type: 'root',
      version: 1,
    },
  });
}

export function createGhostAdminClient(options: GhostAdminClientOptions): AdminApiClient {
  const ownerReader = assertOwnerDueDiligenceEmail(options.ownerReader);
  const transport = options.transport ?? loopbackGhostTransport;
  const nowMs = options.nowMs ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const newPassword = options.newPassword ?? (() => randomBytes(32).toString('base64url'));
  const onChoiceRefused =
    options.onChoiceRefused ??
    ((setting: string) => console.warn(`site choice not applied by Ghost: ${setting}`));

  function call(
    target: Target,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    extra: { body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<GhostResponse> {
    return transport({
      port: target.port,
      siteHost: target.siteHost,
      method,
      path: `${ADMIN}${path}`,
      body: extra.body,
      headers: extra.headers,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  }

  /** Waits out Ghost's boot; answers whether the site already has its owner. */
  async function isSetUp(target: Target): Promise<boolean> {
    const deadline = nowMs() + options.readyTimeoutMs;
    let last = 'no answer';
    for (;;) {
      try {
        const res = await call(target, 'GET', '/authentication/setup/');
        const status = (res.body as { setup?: { status?: unknown }[] } | undefined)?.setup?.[0]
          ?.status;
        if (res.status === 200 && typeof status === 'boolean') return status;
        last = describe(res);
      } catch (err) {
        last = (err as Error).message;
      }
      if (nowMs() >= deadline) {
        throw new Error(
          `Ghost's Admin API did not answer within ${options.readyTimeoutMs}ms (last: ${last})`
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /** The one time a password exists: it never leaves this function. */
  async function firstBuild(
    target: Target,
    { ownerEmail, siteTitle }: TenantDescriptor
  ): Promise<string> {
    const password = newPassword();
    const origin = { Origin: `https://${target.siteHost}` };
    expectStatus(
      await call(target, 'POST', '/authentication/setup/', {
        body: {
          setup: [
            {
              name: OWNER_NAME_PLACEHOLDER,
              email: ownerEmail,
              password,
              blogTitle: siteTitle ?? SITE_TITLE_PLACEHOLDER,
            },
          ],
        },
      }),
      201,
      'site setup'
    );
    const signIn = await call(target, 'POST', '/session/', {
      body: { username: ownerEmail, password },
      headers: origin,
    });
    expectStatus(signIn, 201, 'the first sign-in');
    const session = { ...origin, Cookie: sessionCookie(signIn) };
    try {
      const me = await call(target, 'GET', '/users/me/', { headers: session });
      expectStatus(me, 200, 'reading the owner');
      const id = (me.body as { users?: { id?: unknown }[] }).users?.[0]?.id;
      if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id)) {
        throw new Error('Ghost returned no owner id');
      }
      const tokenRes = await call(target, 'GET', `/users/${id}/token/`, { headers: session });
      expectStatus(tokenRes, 200, "reading the owner's staff access token");
      const apiKey = (tokenRes.body as { apiKey?: { id?: unknown; secret?: unknown } }).apiKey;
      const key = `${String(apiKey?.id)}:${String(apiKey?.secret)}`;
      if (!isAdminApiKey(key)) throw new Error('Ghost returned no usable staff access token');
      return key;
    } finally {
      await call(target, 'DELETE', '/session/', { headers: session }).catch(() => undefined);
    }
  }

  async function applySettings(
    target: Target,
    slot: SlotName,
    key: string,
    descriptor: TenantDescriptor,
    freshSite: boolean
  ): Promise<void> {
    const rendered = renderSettings(descriptor, options.zones);
    const wanted: Record<string, string> = {
      codeinjection_head: rendered.codeinjection_head,
      codeinjection_foot: rendered.codeinjection_foot,
      members_support_address: rendered.members_support_address,
    };
    // Ghost's default tagline and X and Facebook links name Ghost's own accounts.
    // Blanked on a fresh site only: a later configure must not overwrite what the publisher wrote.
    if (freshSite) {
      wanted.description = '';
      wanted.twitter = '';
      wanted.facebook = '';
    }
    const res = await call(target, 'PUT', '/settings/', {
      body: { settings: Object.entries(wanted).map(([k, value]) => ({ key: k, value })) },
      headers: { Authorization: `Ghost ${adminApiToken(key, Math.floor(nowMs() / 1000))}` },
    });
    if (res.status === 401 || res.status === 403) {
      throw new AdminAccessLostError(
        slot,
        `Ghost no longer accepts the stored owner access token (${describe(res)}): ` +
          'the site owner regenerated or revoked it'
      );
    }
    expectStatus(res, 200, 'the settings update');
    const got = new Map(
      ((res.body as { settings?: { key: string; value: unknown }[] }).settings ?? []).map((s) => [
        s.key,
        s.value ?? '',
      ])
    );
    for (const [k, value] of Object.entries(wanted)) {
      if (got.get(k) !== value) {
        throw new Error(`Ghost did not apply ${k}: it reads back a different value`);
      }
    }
  }

  /**
   * Writes the visitor's choices on a first build, one setting per request so a
   * refusal names its setting alone. A refused or unreadable choice keeps Ghost's
   * default and is reported by name only; it never fails the build.
   */
  async function applyChoices(target: Target, key: string, choices: SiteChoices): Promise<void> {
    const wanted: [string, string][] = [];
    if (choices.accentColour !== undefined) wanted.push(['accent_color', choices.accentColour]);
    if (choices.description !== undefined) wanted.push(['description', choices.description]);
    for (const [name, value] of wanted) {
      let applied = false;
      try {
        const res = await call(target, 'PUT', '/settings/', {
          body: { settings: [{ key: name, value }] },
          headers: { Authorization: `Ghost ${adminApiToken(key, Math.floor(nowMs() / 1000))}` },
        });
        const back = (
          res.body as { settings?: { key: string; value: unknown }[] } | undefined
        )?.settings?.find((s) => s.key === name)?.value;
        applied = res.status === 200 && back === value;
      } catch {
        applied = false;
      }
      if (!applied) onChoiceRefused(name);
    }
  }

  /**
   * Run on a first build only: deletes Ghost's "Coming soon" fixture post (a
   * post already gone is success) and sets the About page, which keeps its
   * slug, to the two placeholders the paid path sets. Never run on a later
   * configure, which would overwrite the owner's words. Safe to repeat.
   */
  async function replaceFixtureContent(target: Target, slot: SlotName, key: string): Promise<void> {
    const headers = { Authorization: `Ghost ${adminApiToken(key, Math.floor(nowMs() / 1000))}` };
    const post = await call(
      target,
      'GET',
      `/posts/?limit=1&filter=${encodeURIComponent(`slug:'${FIXTURE_POST_SLUG}'`)}`,
      { headers }
    );
    refuseIfAccessLost(post, slot, 'looking up the Coming soon post');
    expectStatus(post, 200, 'looking up the Coming soon post');
    const fixture = (post.body as { posts?: { id?: unknown }[] } | undefined)?.posts?.[0];
    if (fixture !== undefined) {
      const id = fixture.id;
      if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id)) {
        throw new Error('Ghost returned no usable id for the Coming soon post');
      }
      const deleted = await call(target, 'DELETE', `/posts/${id}/`, { headers });
      refuseIfAccessLost(deleted, slot, 'deleting the Coming soon post');
      expectStatus(deleted, 204, 'deleting the Coming soon post');
    }
    const page = await call(
      target,
      'GET',
      `/pages/?limit=1&filter=${encodeURIComponent(`slug:'${ABOUT_PAGE_SLUG}'`)}`,
      { headers }
    );
    refuseIfAccessLost(page, slot, 'looking up the About page');
    expectStatus(page, 200, 'looking up the About page');
    const about = (page.body as { pages?: { id?: unknown; updated_at?: unknown }[] } | undefined)
      ?.pages?.[0];
    if (about === undefined) return; // no About page: nothing to replace, as the paid path's update
    const aboutId = about.id;
    if (typeof aboutId !== 'string' || !/^[0-9a-f]{24}$/.test(aboutId)) {
      throw new Error('Ghost returned no usable id for the About page');
    }
    // Ghost refuses an edit without the updated_at it last returned (two-edits check).
    const aboutUpdatedAt = about.updated_at;
    if (typeof aboutUpdatedAt !== 'string' || aboutUpdatedAt === '') {
      throw new Error('Ghost returned no usable updated_at for the About page');
    }
    const set = await call(target, 'PUT', `/pages/${aboutId}/`, {
      body: {
        pages: [{ title: ABOUT_PAGE_TITLE, lexical: aboutLexical(), updated_at: aboutUpdatedAt }],
      },
      headers,
    });
    refuseIfAccessLost(set, slot, 'setting the About page');
    expectStatus(set, 200, 'setting the About page');
    const title = (set.body as { pages?: { title?: unknown }[] } | undefined)?.pages?.[0]?.title;
    if (title !== ABOUT_PAGE_TITLE) {
      throw new Error('Ghost did not set the About page title: it reads back a different value');
    }
  }

  /**
   * Adds the owner to this demo as a Ghost member: a reader of the site, with
   * no staff role and no access to its admin. Safe to repeat. The owner's
   * address is never put in an error.
   */
  async function ensureOwnerReader(target: Target, slot: SlotName, key: string): Promise<void> {
    const headers = {
      Authorization: `Ghost ${adminApiToken(key, Math.floor(nowMs() / 1000))}`,
    };
    const lookup = await call(
      target,
      'GET',
      `/members/?limit=1&filter=${encodeURIComponent(`email:'${ownerReader}'`)}`,
      { headers }
    );
    if (lookup.status === 401 || lookup.status === 403) {
      throw new AdminAccessLostError(slot, 'Ghost no longer accepts the stored owner access token');
    }
    if (lookup.status !== 200) {
      throw new Error(`Ghost refused looking up the due-diligence reader: ${lookup.status}`);
    }
    const present = (lookup.body as { members?: unknown[] } | undefined)?.members ?? [];
    if (present.length > 0) return;
    const created = await call(target, 'POST', '/members/', {
      body: { members: [{ email: ownerReader }] },
      headers,
    });
    if (created.status !== 201) {
      throw new Error(`Ghost refused adding the due-diligence reader: ${created.status}`);
    }
    const stored = (created.body as { members?: { email?: unknown }[] } | undefined)?.members?.[0]
      ?.email;
    if (typeof stored !== 'string' || stored.toLowerCase() !== ownerReader.toLowerCase()) {
      throw new Error('Ghost did not read back the due-diligence reader it was asked to add');
    }
  }

  return {
    async configure(baseUrl, descriptor, slot, choices) {
      const target: Target = {
        port: Number(new URL(baseUrl).port),
        siteHost: new URL(descriptor.siteUrl).host,
      };
      if (!(await isSetUp(target))) {
        // A fresh site: anything stored for this slot belongs to a tenancy
        // whose data is gone, so it is dropped before a new token exists.
        await options.keyStore.remove(slot);
        const key = await firstBuild(target, descriptor);
        await options.keyStore.write(slot, key);
        await applySettings(target, slot, key, descriptor, true);
        if (choices !== undefined) await applyChoices(target, key, choices);
        await replaceFixtureContent(target, slot, key);
        await ensureOwnerReader(target, slot, key);
        return;
      }
      const key = await options.keyStore.read(slot);
      if (key === null) {
        throw new AdminAccessLostError(slot, 'no owner access token is stored for this site');
      }
      await applySettings(target, slot, key, descriptor, false);
      await ensureOwnerReader(target, slot, key);
    },

    async forget(slot) {
      await options.keyStore.remove(slot);
    },
  };
}
