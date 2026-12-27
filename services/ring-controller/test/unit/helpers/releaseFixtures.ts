import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CANDIDATE_ASSET,
  PROMOTION_PREDICATE_TYPE,
  RELEASE_REPO,
} from '../../../src/releaseSource.js';
import type {
  FetchText,
  FetchTextOptions,
  ReleaseSourceConfig,
  VerifyRun,
  VerifyRunOptions,
} from '../../../src/releaseSource.js';

export const GATES = [
  'core-untouched',
  'smoke',
  'storage',
  'theme-scan',
  'mail',
  'content-policy',
  'node-env',
] as const;

export const hex = (char: string): string => char.repeat(64);
export const digestOf = (char: string): string => `sha256:${hex(char)}`;
export const tagOf = (char: string): string => `promotion-${hex(char)}`;

export const LISTING_BASE = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=100`;
export const LISTING_URL = `${LISTING_BASE}&page=1`;

let fakeBin: string | undefined;
/** A directory holding one executable `gh`, the PATH the rig gives the verifier by default. The rig's runner never starts it. */
export function fakeGhDir(): string {
  if (fakeBin === undefined) {
    fakeBin = mkdtempSync(join(tmpdir(), 'ring-release-gh-'));
    const file = join(fakeBin, 'gh');
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
  }
  return fakeBin;
}
export const assetUrl = (char: string): string =>
  `https://github.com/${RELEASE_REPO}/releases/download/${tagOf(char)}/${CANDIDATE_ASSET}`;

export type Json = Record<string, unknown>;

/** A well-formed fast-path predicate for the digest made from `char`. */
export function fastPredicate(char: string, overrides: Json = {}): Json {
  return {
    schema: 'promotion/v1',
    digest: digestOf(char),
    version: 'v6.66.0',
    fromVersion: 'v6.65.0',
    route: 'fast-path',
    policySha256: hex('c'),
    classification: { ok: true },
    gates: { ok: true, results: GATES.map((name) => ({ name, ok: true })) },
    refusals: [],
    ...overrides,
  };
}

/** A well-formed consent predicate: the refused route. */
export function consentPredicate(char: string, overrides: Json = {}): Json {
  return {
    ...fastPredicate(char),
    route: 'consent',
    classification: { ok: false },
    refusals: [{ source: 'classification', reason: 'forward-only', detail: 'x' }],
    ...overrides,
  };
}

/** One row of `gh attestation verify --format json`. */
export function verifiedRow(
  char: string,
  predicate: unknown,
  overrides: { predicateType?: string; subjects?: unknown } = {}
): Json {
  return {
    verificationResult: {
      statement: {
        predicateType: overrides.predicateType ?? PROMOTION_PREDICATE_TYPE,
        subject: overrides.subjects ?? [{ digest: { sha256: hex(char) } }],
        predicate,
      },
    },
  };
}

export function candidateEntry(char: string, publishedAt: string, overrides: Json = {}): Json {
  return {
    tag_name: tagOf(char),
    draft: false,
    prerelease: false,
    published_at: publishedAt,
    assets: [{ name: CANDIDATE_ASSET }],
    ...overrides,
  };
}

export interface Rig {
  config: ReleaseSourceConfig;
  fetched: string[];
  verified: { binary: string; args: readonly string[]; options: VerifyRunOptions }[];
  fetchOptions: FetchTextOptions[];
}

export interface RigInput {
  /** The listing body (page 1), or a function that throws to fail the read. */
  listing: string | (() => string);
  /** The body of each listing page, by page number from 1; a page with no body is an empty list. */
  pageOf?: (page: number) => string;
  /** Asset bodies by candidate char; a missing char fails the read. */
  assets?: Record<string, string>;
  exitCode?: number;
  stdout?: string | (() => string);
  runThrows?: boolean;
  environment?: Readonly<Record<string, string | undefined>>;
}

/** A source with fake reads and a fake verifier. */
export function rig(input: RigInput): Rig {
  const fetched: string[] = [];
  const fetchOptions: FetchTextOptions[] = [];
  const verified: Rig['verified'] = [];
  const fetchText: FetchText = async (url, options) => {
    fetched.push(url);
    fetchOptions.push(options);
    if (url.startsWith(LISTING_BASE)) {
      const page = Number(new URL(url).searchParams.get('page'));
      if (input.pageOf !== undefined) return input.pageOf(page);
      if (page !== 1) return '[]';
      return typeof input.listing === 'function' ? input.listing() : input.listing;
    }
    for (const [char, body] of Object.entries(input.assets ?? {})) {
      if (url === assetUrl(char)) return body;
    }
    throw new Error('no such read');
  };
  const run: VerifyRun = async (binary, args, options) => {
    verified.push({ binary: binary.path, args, options });
    if (input.runThrows === true) throw new Error('could not run');
    const stdout = typeof input.stdout === 'function' ? input.stdout() : (input.stdout ?? '[]');
    return { exitCode: input.exitCode ?? 0, stdout };
  };
  return {
    config: {
      fetchText,
      run,
      environment: input.environment ?? { PATH: fakeGhDir() },
    },
    fetched,
    verified,
    fetchOptions,
  };
}

/** The usual good world: one candidate whose verified verdict and asset agree. */
export function goodRig(overrides: Partial<RigInput> = {}, char = 'a'): Rig {
  const predicate = fastPredicate(char);
  return rig({
    listing: JSON.stringify([candidateEntry(char, '2026-11-20T10:00:00Z')]),
    assets: { [char]: JSON.stringify(predicate) },
    stdout: JSON.stringify([verifiedRow(char, predicate)]),
    ...overrides,
  });
}
