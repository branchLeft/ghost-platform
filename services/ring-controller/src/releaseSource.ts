import type { Release } from './ringController.js';
import { resolveAllowedBinary, runNoShellProcess, type ResolvedBinary } from './releaseGates.js';

/**
 * The release adapter of the ring controller: reads the one release the
 * controller is given (digest, version, route) and refuses to invent one.
 *
 * Source: a published GitHub Release per candidate, tagged
 * `promotion-<64 hex digest>`, carrying the promotion predicate as an asset.
 * The tag and the asset are only a hint at which digest to look at. The
 * authority is the `promotion/v1` attestation on that digest, verified with
 * `gh attestation verify` against the one signer workflow, and digest, version
 * and route are taken from the verified statement alone.
 *
 * Every outcome other than a verified release is no release: nothing published
 * is `none`, and anything unreadable, unverifiable or malformed is `refused`
 * with a reason. Neither carries a default release. Only the newest candidate
 * is ever examined, so a refused newest candidate is never replaced by an
 * older one.
 */

/** The repository that publishes candidates and signs verdicts. */
export const RELEASE_REPO = 'branchLeft/ghost-platform';
/** The tenant image whose digest a candidate names. */
export const RELEASE_IMAGE = 'ghcr.io/branchleft/ghost-tenant';
/** The only workflow whose signature on a verdict is accepted. */
export const PROMOTION_SIGNER_WORKFLOW = `${RELEASE_REPO}/.github/workflows/promote-candidate.yml`;
/** The attestation's predicate type. */
export const PROMOTION_PREDICATE_TYPE = 'https://github.com/branchLeft/ghost-platform/promotion/v1';
/** The predicate's schema word. */
export const PROMOTION_SCHEMA = 'promotion/v1';
/** A candidate's release tag: the digest it names, in lower case hex. */
export const CANDIDATE_TAG_PATTERN = /^promotion-([0-9a-f]{64})$/;
/** The one asset a candidate's release carries. */
export const CANDIDATE_ASSET = 'promotion-predicate.json';

/** The listing read, and the asset read: one request each. */
export const DEFAULT_FETCH_TIMEOUT_MS = 30 * 1000;
/** The verifier child's own limit; a late child is killed, not left running. */
export const DEFAULT_VERIFY_TIMEOUT_MS = 2 * 60 * 1000;

/** Larger than any real listing or predicate; a longer body is refused. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The listing's page size, and the most pages read before the listing is refused as truncated. */
const LISTING_PAGE_SIZE = 100;
const MAX_LISTING_PAGES = 10;
const LISTING_BASE = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=${LISTING_PAGE_SIZE}`;

/**
 * The only variables the verifier child receives. No GH_HOST and no enterprise
 * token, so it can only ask github.com. A token is passed only when the caller
 * has one, and none of these can be a model key.
 */
const CHILD_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_CONFIG_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

const SHA256_HEX = /^[0-9a-f]{64}$/;
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const REQUIRED_GATES: readonly string[] = Object.freeze([
  'core-untouched',
  'smoke',
  'storage',
  'theme-scan',
  'mail',
  'content-policy',
  'node-env',
]);

export type ReleaseRefusal =
  | 'listing-unreadable'
  | 'listing-malformed'
  | 'listing-truncated'
  | 'newest-ambiguous'
  | 'asset-missing'
  | 'asset-unreadable'
  | 'asset-malformed'
  | 'verify-failed'
  | 'verify-output-unreadable'
  | 'no-verified-statement'
  | 'subject-mismatch'
  | 'predicate-malformed'
  | 'statements-disagree'
  | 'asset-mismatch'
  | 'release-source-failed';

/**
 * `none`: no candidate is published. `refused`: one is, and it cannot be
 * taken. Neither carries a release. The detail is fixed wording, never a
 * child's output or a response body.
 */
export type ReleaseReading =
  | { status: 'release'; release: Release }
  | { status: 'none' }
  | { status: 'refused'; reason: ReleaseRefusal; detail: string };

export interface FetchTextOptions {
  timeoutMs: number;
  maxBytes: number;
}

/** Reads one https URL as text. Rejects on any status other than 200, a body over the limit, or the deadline. */
export type FetchText = (url: string, options: FetchTextOptions) => Promise<string>;

export interface VerifyRunOptions {
  timeoutMs: number;
  env: Record<string, string>;
}

/**
 * Runs the verifier and resolves with its exit code and standard output (empty
 * unless it exited 0). Injected so tests never start `gh`. A child killed at
 * its limit, or one that cannot be started, rejects.
 */
export type VerifyRun = (
  binary: ResolvedBinary,
  args: readonly string[],
  options: VerifyRunOptions
) => Promise<{ exitCode: number; stdout: string }>;

export interface ReleaseSourceConfig {
  /**
   * The environment the verifier is given a minimal subset of, and the PATH its
   * `gh` is resolved from once, to an absolute path. Passed in by the caller (the
   * process entry is the only reader of the process environment); empty when left
   * out, so no `gh` resolves and no verifier runs.
   */
  environment?: Readonly<Record<string, string | undefined>>;
  fetchTimeoutMs?: number;
  verifyTimeoutMs?: number;
  fetchText?: FetchText;
  run?: VerifyRun;
}

/** The verifier child's environment: the listed keys the source sets, plus two fixed switches, nothing else. */
export function verifierEnvironment(
  source: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const env: Record<string, string> = {
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  };
  for (const key of CHILD_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** The default reader: global fetch, a deadline, and a cap on the body. */
export function createFetchText(fetchImpl: typeof fetch = fetch): FetchText {
  return async (url, options) => {
    if (!url.startsWith('https://')) throw new Error('only https is read');
    const response = await fetchImpl(url, {
      redirect: 'follow',
      headers: { accept: 'application/json, application/octet-stream' },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (response.status !== 200) throw new Error(`the read answered ${response.status}`);
    if (response.body === null) throw new Error('the read had no body');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > options.maxBytes) {
        await reader.cancel();
        throw new Error('the body is over the limit');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  };
}

/**
 * The default verifier runner: a real child process, no shell, a minimal
 * environment, killed at its timeout. Standard error is discarded and standard
 * output is returned only for a clean exit, so nothing the child printed on a
 * failure can reach a hold detail.
 */
// Not exported: the only caller is createReadRelease's default, so no other module can name a runner.
const runVerifierProcess: VerifyRun = (binary, args, options) =>
  runNoShellProcess(binary, args, options);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const refused = (reason: ReleaseRefusal, detail: string): ReleaseReading => ({
  status: 'refused',
  reason,
  detail,
});

interface Candidate {
  tag: string;
  digest: string;
  publishedAt: number;
  assetNames: readonly string[];
}

/**
 * The candidate releases in a listing, newest first. Releases of other kinds
 * (other tags, drafts, pre-releases) are not candidates and are skipped; a
 * candidate that cannot be read makes the whole listing refused.
 */
interface ListingPage {
  candidates: Candidate[];
  /** Every release on the page, candidate or not: a short page is the end of the listing. */
  entries: number;
}

function readCandidates(text: string): ListingPage | ReleaseReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refused('listing-malformed', 'the release listing is not JSON');
  }
  if (!Array.isArray(parsed))
    return refused('listing-malformed', 'the release listing is not a list');
  const candidates: Candidate[] = [];
  for (const entry of parsed as unknown[]) {
    if (!isRecord(entry) || typeof entry.tag_name !== 'string') {
      return refused('listing-malformed', 'a release in the listing has no tag');
    }
    const match = CANDIDATE_TAG_PATTERN.exec(entry.tag_name);
    if (match === null) continue;
    if (entry.draft !== false || entry.prerelease !== false) continue;
    const publishedAt =
      typeof entry.published_at === 'string' ? Date.parse(entry.published_at) : Number.NaN;
    if (Number.isNaN(publishedAt) || !Array.isArray(entry.assets)) {
      return refused('listing-malformed', 'a candidate has no readable publish time or assets');
    }
    const assetNames: string[] = [];
    for (const asset of entry.assets as unknown[]) {
      if (!isRecord(asset) || typeof asset.name !== 'string') {
        return refused('listing-malformed', 'a candidate has an asset with no name');
      }
      assetNames.push(asset.name);
    }
    candidates.push({
      tag: entry.tag_name,
      digest: `sha256:${match[1] ?? ''}`,
      publishedAt,
      assetNames,
    });
  }
  return {
    candidates: candidates.sort((a, b) => b.publishedAt - a.publishedAt),
    entries: parsed.length,
  };
}

interface Predicate {
  digest: string;
  version: string;
  fromVersion: string;
  route: 'fast-path' | 'consent';
}

/**
 * Accepts a predicate only when it is for exactly this digest, well formed,
 * and, on the fast path, carries its own evidence: a reversible classification,
 * a green gate record holding each required gate once, and no refusal. A
 * consent predicate is a well-formed record of the refused route.
 */
function checkPredicate(value: unknown, digest: string): Predicate | string {
  if (!isRecord(value) || value.schema !== PROMOTION_SCHEMA) {
    return `the predicate schema is not ${PROMOTION_SCHEMA}`;
  }
  if (value.digest !== digest) return 'the predicate is for another digest';
  const { version, fromVersion, route } = value;
  if (typeof version !== 'string' || !RELEASE_TAG.test(version)) {
    return 'the version is not a plain release tag';
  }
  if (typeof fromVersion !== 'string' || !RELEASE_TAG.test(fromVersion)) {
    return 'the from-version is not a plain release tag';
  }
  if (typeof value.policySha256 !== 'string' || !SHA256_HEX.test(value.policySha256)) {
    return 'the predicate carries no sha256 policy hash';
  }
  if (route !== 'fast-path' && route !== 'consent') {
    return 'the route is neither fast-path nor consent';
  }
  const { classification, gates, refusals } = value;
  if (!isRecord(classification) || !isRecord(gates)) {
    return 'the classification or gate section is missing';
  }
  if (!Array.isArray(refusals) || !Array.isArray(gates.results)) {
    return 'the refusals or gate results are not lists';
  }
  const predicate: Predicate = { digest, version, fromVersion, route };
  if (route === 'consent') return predicate;

  if (refusals.length > 0) return 'a fast-path predicate lists a refusal';
  if (classification.ok !== true)
    return 'a fast-path predicate without a reversible classification';
  if (gates.ok !== true) return 'a fast-path predicate without a green gate record';
  const results = gates.results as unknown[];
  for (const name of REQUIRED_GATES) {
    const rows = results.filter((row) => isRecord(row) && row.name === name);
    const row = rows[0];
    if (rows.length !== 1 || !isRecord(row) || row.ok !== true) {
      return `a fast-path predicate without a green ${name} gate`;
    }
  }
  if (results.some((row) => !isRecord(row) || row.ok !== true)) {
    return 'a fast-path predicate with a red gate result';
  }
  return predicate;
}

/** The argument list of the one verification: every identity flag fixed, only the digest chosen. */
export function verifyArguments(digest: string): string[] {
  return [
    'attestation',
    'verify',
    `oci://${RELEASE_IMAGE}@${digest}`,
    '--repo',
    RELEASE_REPO,
    '--signer-workflow',
    PROMOTION_SIGNER_WORKFLOW,
    '--source-ref',
    'refs/heads/main',
    '--cert-oidc-issuer',
    'https://token.actions.githubusercontent.com',
    '--deny-self-hosted-runners',
    '--predicate-type',
    PROMOTION_PREDICATE_TYPE,
    '--format',
    'json',
    // The signed bundle is read from the image's own registry entry: no GitHub
    // API call and no account, since verification is cryptographic.
    '--bundle-from-oci',
  ];
}

/**
 * The statements `gh` verified, taken at their word only when each promotion
 * statement names exactly this digest as its one subject, its predicate passes
 * the shape check, and every such statement agrees on version and route.
 */
function readVerified(stdout: string, digest: string): Predicate | ReleaseReading {
  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    return refused('verify-output-unreadable', 'the verifier printed no JSON');
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return refused('no-verified-statement', 'the verifier verified no statement');
  }
  const predicates: Predicate[] = [];
  for (const row of rows as unknown[]) {
    const result = isRecord(row) ? row.verificationResult : undefined;
    const statement = isRecord(result) ? result.statement : undefined;
    if (!isRecord(statement) || statement.predicateType !== PROMOTION_PREDICATE_TYPE) continue;
    const subjects: unknown[] = Array.isArray(statement.subject) ? statement.subject : [];
    const subject = subjects[0];
    const subjectDigest =
      isRecord(subject) && isRecord(subject.digest) ? subject.digest.sha256 : undefined;
    if (subjects.length !== 1 || `sha256:${String(subjectDigest)}` !== digest) {
      return refused('subject-mismatch', 'a statement is for another digest');
    }
    const checked = checkPredicate(statement.predicate, digest);
    if (typeof checked === 'string') return refused('predicate-malformed', checked);
    predicates.push(checked);
  }
  const first = predicates[0];
  if (first === undefined) {
    return refused('no-verified-statement', 'no verified statement is a promotion verdict');
  }
  const agree = predicates.every(
    (p) =>
      p.version === first.version && p.fromVersion === first.fromVersion && p.route === first.route
  );
  if (!agree) return refused('statements-disagree', 'the verified statements differ');
  return first;
}

/**
 * Builds `readRelease()`. It never rejects: every failure is a `refused`
 * reading, so the caller can only hold or refuse, never run on a guess.
 */
export function createReadRelease(config: ReleaseSourceConfig = {}): () => Promise<ReleaseReading> {
  const fetchText = config.fetchText ?? createFetchText();
  const run = config.run ?? runVerifierProcess;
  // gh is resolved here, once, at startup, from the PATH the caller gives. A name is never run.
  // A PATH that throws on read is held for the reads, which then refuse rather than reject.
  let verifierBinary: ResolvedBinary | undefined;
  let resolveFailed = false;
  try {
    verifierBinary = resolveAllowedBinary('gh', config.environment?.PATH);
  } catch {
    resolveFailed = true;
  }
  const fetchTimeoutMs = config.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const verifyTimeoutMs = config.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;

  async function read(): Promise<ReleaseReading> {
    if (resolveFailed) throw new Error('gh could not be resolved');
    // Pages are read until two candidates are found (the newest and the one it must not tie) or the
    // listing ends. A listing that runs past the page limit is refused, never read as "none".
    const candidates: Candidate[] = [];
    let ended = false;
    for (let page = 1; page <= MAX_LISTING_PAGES && !ended && candidates.length < 2; page += 1) {
      let listing: string;
      try {
        listing = await fetchText(`${LISTING_BASE}&page=${page}`, {
          timeoutMs: fetchTimeoutMs,
          maxBytes: MAX_BODY_BYTES,
        });
      } catch {
        return refused('listing-unreadable', 'the release listing could not be read');
      }
      const listingPage = readCandidates(listing);
      if (!('candidates' in listingPage)) return listingPage;
      candidates.push(...listingPage.candidates);
      ended = listingPage.entries < LISTING_PAGE_SIZE;
    }
    if (!ended && candidates.length < 2) {
      return refused('listing-truncated', 'the release listing is longer than it will read');
    }
    const newest = candidates[0];
    if (newest === undefined) return { status: 'none' };
    if (candidates[1]?.publishedAt === newest.publishedAt) {
      return refused('newest-ambiguous', 'two candidates were published at the same time');
    }
    if (newest.assetNames.filter((name) => name === CANDIDATE_ASSET).length !== 1) {
      return refused('asset-missing', 'the newest candidate has not exactly one predicate asset');
    }

    let assetText: string;
    try {
      assetText = await fetchText(
        `https://github.com/${RELEASE_REPO}/releases/download/${newest.tag}/${CANDIDATE_ASSET}`,
        { timeoutMs: fetchTimeoutMs, maxBytes: MAX_BODY_BYTES }
      );
    } catch {
      return refused('asset-unreadable', 'the candidate predicate could not be read');
    }
    let asset: unknown;
    try {
      asset = JSON.parse(assetText);
    } catch {
      return refused('asset-malformed', 'the candidate predicate is not JSON');
    }
    if (!isRecord(asset))
      return refused('asset-malformed', 'the candidate predicate is not an object');

    const binary = verifierBinary;
    if (binary === undefined) {
      return refused('verify-failed', 'gh is not on the verifier PATH');
    }
    const env = verifierEnvironment(config.environment ?? {});
    let verified: { exitCode: number; stdout: string };
    try {
      verified = await run(binary, verifyArguments(newest.digest), {
        timeoutMs: verifyTimeoutMs,
        env,
      });
    } catch {
      return refused('verify-failed', 'the attestation could not be verified in time');
    }
    if (verified.exitCode !== 0) {
      return refused('verify-failed', `the attestation did not verify (exit ${verified.exitCode})`);
    }
    const predicate = readVerified(verified.stdout, newest.digest);
    if ('status' in predicate) return predicate;

    // The asset is a hint and a record for people. It must say what the signed
    // verdict says, and the signed verdict wins by being the only thing read.
    if (
      asset.digest !== predicate.digest ||
      asset.version !== predicate.version ||
      asset.fromVersion !== predicate.fromVersion ||
      asset.route !== predicate.route
    ) {
      return refused('asset-mismatch', 'the candidate predicate differs from the verified verdict');
    }
    return {
      status: 'release',
      release: { digest: predicate.digest, version: predicate.version, route: predicate.route },
    };
  }

  return async () => {
    try {
      return await read();
    } catch {
      return refused('release-source-failed', 'the release source failed');
    }
  };
}
