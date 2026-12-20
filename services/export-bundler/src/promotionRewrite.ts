/**
 * The rewrite half of a promotion: a demo's content export, before Ghost's own
 * import, with its links pointed at the tenant's media address, its staff
 * removed and the settings the tenant owns left to the tenant. Pure: it takes
 * the parsed export and returns a new one; nothing here reads a file, a
 * network or a key. The rules follow the probe's rewrite_export in
 * adapters/scanning-storage/probe/probe_model.py, so the two agree.
 */

type Json = Record<string, unknown>;

/** The demo's path under /content/ (exact text, e.g. `images/2026/11/my photo (1).JPG`) to the URL the upload step answered. */
export type UploadMap = ReadonlyMap<string, string>;

export const PLACEHOLDER = '__GHOST_URL__';
/** The port Ghost listens on inside its container. */
const GHOST_INTERNAL_PORT = 2368;

/**
 * Every spelling of the demo's own origin, from the demo's address: http and https, with the
 * port the address names, without a port, and with Ghost's internal port. Refuses an empty address, a non-http(s) one, and
 * one with a path other than `/`. Longest first where spellings overlap.
 */
export function demoOriginForms(demoAddress: string): string[] {
  if (demoAddress.trim() === '') throw new TypeError('the demo address is empty');
  let url: URL;
  try {
    url = new URL(demoAddress.trim());
  } catch {
    throw new TypeError('the demo address is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('the demo address must be http or https');
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new TypeError('the demo address must be an origin, with at most a trailing slash');
  }
  // Ghost writes its own internal port (2368, as the container listens) into some fields, so
  // that spelling is rewritten whatever the demo's public address names.
  const hosts = new Set([url.host, url.hostname, `${url.hostname}:${GHOST_INTERNAL_PORT}`]);
  const forms = [...hosts].flatMap((host) => [`https://${host}`, `http://${host}`]);
  return forms.sort((a, b) => b.length - a.length);
}

/** Settings the tenant owns: dropped from the export so Ghost keeps the tenant's own values. */
export const TENANT_OWNED_SETTINGS = [
  'accent_color',
  'active_theme',
  'codeinjection_foot',
  'codeinjection_head',
  'locale',
  'timezone',
] as const;

/*
 * Every text field of every table is rewritten, not a list of known link fields. Ghost keeps
 * links in fields the list would miss (secondary_navigation, a card's JSON, an author's bio), and
 * a list goes stale when Ghost adds one. The rewrite replaces exact text only, so a field with no
 * link is unchanged. `leaveOut` (`table.column`) is the one exception, for the control case.
 */

/** A content path left unanswered: the placeholder form, up to a quote, angle bracket or backslash. */
const UNANSWERED = /__GHOST_URL__\/content\/[^"'<>\\]*/g;

export interface RewriteOptions {
  readonly uploads: UploadMap;
  /** The demo's own address, e.g. `https://demo.example/`. Required: a refused empty one never rewrites nothing silently. */
  readonly demoAddress: string;
  /** The tenant's owner: every post's author after the rewrite. */
  readonly ownerId: string;
  /** Control only: `table.column` names left exactly as the demo has them. */
  readonly leaveOut?: readonly string[] | undefined;
}

export interface RewriteResult {
  readonly export: Json;
  /** Content paths the upload did not answer, by reference, left as they are. */
  readonly unanswered: readonly string[];
}

/** The input is not a Ghost content export of the shape this rewrite reads. */
export class ExportShapeError extends Error {
  constructor(detail: string) {
    super(`not a Ghost content export: ${detail}`);
    this.name = 'ExportShapeError';
  }
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dataOf(root: Json): Json {
  const first = Array.isArray(root.db) ? (root.db[0] as unknown) : undefined;
  if (!isRecord(first)) throw new ExportShapeError('db[0] is missing');
  const data = first.data;
  if (!isRecord(data)) throw new ExportShapeError('db[0].data is missing');
  return data;
}

function includesKey(keys: readonly string[], value: unknown): boolean {
  return typeof value === 'string' && keys.includes(value);
}

function rowsOf(data: Json, table: string): Json[] {
  const raw = data[table];
  return Array.isArray(raw) ? raw.filter(isRecord) : [];
}

/** Percent-encoding that also escapes the characters encodeURIComponent leaves alone. */
function strictEncode(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** Every spelling an upload's path can take in the demo's export: raw, and percent-encoded two ways. */
function spellings(path: string): string[] {
  const segments = path.split('/');
  return [
    ...new Set([
      path,
      segments.map((s) => encodeURIComponent(s)).join('/'),
      segments.map(strictEncode).join('/'),
    ]),
  ];
}

type Pair = readonly [from: string, to: string];

function longestFirst(pairs: Pair[]): Pair[] {
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

function uploadPairs(uploads: UploadMap, origins: readonly string[]): Pair[] {
  const pairs: Pair[] = [];
  const prefixes = [PLACEHOLDER, ...origins].map((origin) => `${origin}/content/`);
  for (const [path, url] of uploads) {
    for (const spelling of spellings(path)) {
      for (const prefix of prefixes) pairs.push([prefix + spelling, url]);
    }
  }
  return longestFirst(pairs);
}

/** Exact text replacement, one pair at a time, never a pattern. */
function replaceExact(text: string, pairs: readonly Pair[]): string {
  return pairs.reduce((out, [from, to]) => out.split(from).join(to), text);
}

/** What may follow a demo origin: the end, a path, query or fragment, a port, a quote, a bracket, space, or an escape. */
const ORIGIN_END = String.raw`(?=$|[/?#"'\s\[\]()<>\\&]|:[0-9])`;

/**
 * Replaces each demo origin only where it is the whole host. A longer host that begins with the
 * demo's (`demo.example.com`, `demo.example-two`) is another site and is left alone, and so is a
 * host that ends with it (`my-demo.example`), because the character before must not extend it.
 */
function replaceOrigins(text: string, origins: readonly string[]): string {
  if (origins.length === 0) return text;
  const alternatives = origins.map((origin) => origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![A-Za-z0-9.-])(?:${alternatives.join('|')})${ORIGIN_END}`, 'g');
  return text.replace(pattern, PLACEHOLDER);
}

/**
 * The demo's export, rewritten for a JSON import into the tenant. Every demo
 * spelling of an uploaded file's content path becomes the URL the tenant
 * answered for it; the demo's origin, in any spelling, becomes the placeholder;
 * the demo's users and their role rows go; every post's creator and author is
 * the tenant's owner, one author per post; the settings the tenant owns are
 * dropped. The input is not changed.
 */
export function rewriteExport(exported: unknown, options: RewriteOptions): RewriteResult {
  if (options.ownerId.trim() === '') throw new TypeError('the tenant owner id is empty');
  demoOriginForms(options.demoAddress);
  if (!isRecord(exported)) throw new ExportShapeError('the root is not an object');
  const root = structuredClone(exported);
  const data = dataOf(root);

  const removed = new Set<unknown>(rowsOf(data, 'users').map((u) => u.id));
  delete data.users;
  for (const table of ['roles_users', 'permissions_users']) {
    if (Array.isArray(data[table])) {
      data[table] = rowsOf(data, table).filter((r) => !removed.has(r.user_id));
    }
  }

  for (const post of rowsOf(data, 'posts')) {
    for (const column of ['created_by', 'updated_by']) {
      if (removed.has(post[column])) post[column] = options.ownerId;
    }
  }
  if (Array.isArray(data.posts_authors)) {
    const seenPosts = new Set<unknown>();
    data.posts_authors = rowsOf(data, 'posts_authors').flatMap((link) => {
      if (seenPosts.has(link.post_id)) return [];
      seenPosts.add(link.post_id);
      return [{ ...link, author_id: options.ownerId }];
    });
  }

  if (Array.isArray(data.settings)) {
    data.settings = rowsOf(data, 'settings').filter(
      (r) => !includesKey(TENANT_OWNED_SETTINGS, r.key)
    );
  }

  const origins = demoOriginForms(options.demoAddress);
  const uploads = uploadPairs(options.uploads, origins);
  const leftOut = new Set(options.leaveOut ?? []);
  const unanswered = new Set<string>();
  for (const [table, rows] of Object.entries(data)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows.filter(isRecord)) {
      for (const column of Object.keys(row)) {
        if (leftOut.has(`${table}.${column}`)) continue;
        const value = row[column];
        if (typeof value !== 'string') continue;
        const rewritten = replaceOrigins(replaceExact(value, uploads), origins);
        row[column] = rewritten;
        for (const match of rewritten.matchAll(UNANSWERED)) unanswered.add(match[0].trimEnd());
      }
    }
  }

  return { export: root, unanswered: [...unanswered].sort() };
}
