import type { StateStore } from './executePorts.js';
import type { RegisterEntry, TenantRegisterReader } from './ports.js';
import { readOfflineProof, type OfflineProof, type ProofObjectStore } from './offlineProof.js';
import { readNewestRelease } from './releaseSource.js';
import type { KeyObject } from 'node:crypto';
import type { TableRelease } from './nextMove.js';
import { DEPLOY_ACCOUNT, TENANT_IMAGE } from './slotDeployHost.js';
import type { SlotKeys } from './slotKeys.js';
import type { SshEntryReply } from './sshEntryTransport.js';
import {
  OfflineProofOff,
  runRolloutPass,
  type RolloutHost,
  type RolloutPorts,
  type RolloutResult,
  type RolloutSettings,
  type RolloutSite,
} from './siteRollout.js';

/**
 * The glue between the controller's run and the site rollout pass: which register entries the
 * configured slugs are, the ssh host the pass talks to, the newest release, and the one log line
 * per decision plus the counters. Nothing here decides a move: `runRolloutPass` does.
 */

/** A register that can list its tenants, so a slug can be found. Both registers can. */
export interface ListableRegister extends TenantRegisterReader {
  list(): Promise<RegisterEntry[]>;
  /** The slugs of every paid tenant (one with a tier), in register order. Read only when `sites` is not written. */
  paidSlugs(): Promise<string[]>;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The sites in their configured order, less the held ones. With no list written (`slugs` undefined)
 * the order is the register's, over the paid tenants. A slug the register does not list is an erased
 * site: it is skipped by the rule, and never stops the controller. Only a site the register lists can move.
 *
 * A held slug that no register entry has is refused, so a mistyped hold moves nothing. A paid tenant
 * with no image digest has no site to move yet: it is left out, and `leftOut` is told. A written
 * list is not filtered this way: a digest missing there stops the pass.
 */
export async function resolveRolloutSites(
  register: ListableRegister,
  slugs: readonly string[] | undefined,
  holdSlugs: readonly string[] = [],
  leftOut: (slug: string) => void = () => {}
): Promise<RolloutSite[]> {
  const entries = await register.list();
  if (holdSlugs.some((held) => !entries.some((e) => e.slug === held))) {
    throw new RolloutSettingsProblem('rollout-settings', 'a held site matches no site');
  }
  const chosen = slugs ?? (await register.paidSlugs());
  return chosen
    .filter((slug) => !holdSlugs.includes(slug))
    .filter((slug) => {
      const entry = entries.find((e) => e.slug === slug);
      if (slugs !== undefined || entry === undefined || entry.imageDigest !== undefined)
        return true;
      leftOut(slug);
      return false;
    })
    .map((slug): RolloutSite => {
      const entry = entries.find((e) => e.slug === slug);
      if (entry === undefined) return { slug, tenantId: '', status: 'erased' };
      return {
        slug,
        tenantId: entry.tenantId,
        status: 'ready',
        ...(entry.imageDigest !== undefined && { firstDigest: entry.imageDigest }),
      };
    });
}

/** What the pass needs from the ssh transport: the status verb's reply, and the deploy command's exit code. */
export interface RolloutTransport {
  send(verb: string, slug: string): Promise<SshEntryReply>;
  deploy(keyFile: string, user: string, image: string): Promise<number>;
  prefetchWithProof(slot: string, image: string, proof: OfflineProof): Promise<SshEntryReply>;
}

/**
 * The rollout's host over ssh. `status` is the host's status reply (the `health=` and `running=`
 * lines are read by the pass). `deploy` is the slot's own forced deploy command with the tenant
 * image pinned by digest; it is the same call the first deploy makes.
 */
/** Trouble with the rollout's own settings or files, named by one word: the pass stops with it. */
export class RolloutSettingsProblem extends Error {
  constructor(
    readonly reason: string,
    message: string = reason
  ) {
    super(message);
  }
}

/** The result when the rollout's settings could not be used at all: stopped, the controller goes on. */
export const STOPPED_SETTINGS: RolloutResult = {
  state: 'stopped',
  reason: 'rollout-settings',
  site: null,
  moved: 0,
  skipped: [],
  release: null,
};

export function sshRolloutHost(
  transport: RolloutTransport,
  keys: Pick<SlotKeys, 'privateKeyPath'>,
  proofs: ProofObjectStore,
  offlineProofOn: boolean
): RolloutHost {
  return {
    async prepare(slug: string, digest: string): Promise<void> {
      if (!DIGEST.test(digest)) throw new Error('the digest is not sha256 with 64 hex digits');
      if (!offlineProofOn) throw new OfflineProofOff();
      const proof = await readOfflineProof(proofs, digest);
      const reply = await transport.prefetchWithProof(slug, `${TENANT_IMAGE}@${digest}`, proof);
      const lines = reply.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
      const passed = lines.includes(`attestation=pass digest=${digest}`);
      if (reply.code !== 0 || !lines.includes('prefetch=done') || !passed) {
        throw new Error(`the offline proof was not confirmed (exit ${String(reply.code)})`);
      }
    },
    async status(slug: string): Promise<string> {
      const reply = await transport.send('status', slug);
      if (reply.code !== 0) throw new Error(`status failed (exit ${String(reply.code)})`);
      return reply.stdout;
    },
    async deploy(slug: string, digest: string): Promise<void> {
      if (!DIGEST.test(digest)) throw new Error('the digest is not sha256 with 64 hex digits');
      const keyFile = await keys.privateKeyPath(slug);
      const code = await transport.deploy(keyFile, DEPLOY_ACCOUNT, `${TENANT_IMAGE}@${digest}`);
      if (code !== 0) throw new Error(`the deploy command failed (exit ${String(code)})`);
    },
  };
}

/** The newest accepted release from the release-records storage, or null when none is offered. */
export function newestReleaseFrom(
  store: ProofObjectStore,
  trustedKeys: readonly KeyObject[],
  now: () => string
): () => Promise<TableRelease | null> {
  return async () => {
    const reading = await readNewestRelease({ store, trustedKeys, now: new Date(now()) });
    if (reading.kind !== 'offer') return null;
    return {
      goesBackTo: reading.release.goesBackTo,
      digest: reading.release.digest,
      version: reading.release.ghostVersion,
      releasedAt: Date.parse(reading.release.acceptedAt),
    };
  };
}

/** The counters one pass adds to, as its log line. They start at zero each run: a log reader sums them. */
export interface RolloutCounts {
  rollout_moves_total: number;
  rollout_skipped_total: number;
  rollout_stopped_total: Record<string, number>;
  /** 1 when this pass stopped, 0 otherwise. */
  rollout_stopped: 0 | 1;
}

export function emptyCounts(): RolloutCounts {
  return {
    rollout_moves_total: 0,
    rollout_skipped_total: 0,
    rollout_stopped_total: {},
    rollout_stopped: 0,
  };
}

/** Adds one pass's result to the counts. A stop sets the gauge; any other result clears it. */
export function countResult(counts: RolloutCounts, result: RolloutResult): void {
  counts.rollout_stopped = result.state === 'stopped' ? 1 : 0;
  counts.rollout_moves_total += result.moved;
  counts.rollout_skipped_total += result.skipped.length;
  if (result.state === 'stopped' && result.reason !== null) {
    counts.rollout_stopped_total[result.reason] =
      (counts.rollout_stopped_total[result.reason] ?? 0) + 1;
  }
}

/**
 * The one line the host reads on each pass, exactly as the note decided:
 * `rollout state=<idle|moving|waiting|stopped> reason=<word or -> moved=<n> skipped=<n> release=<12 hex or ->`.
 * The release is the first 12 hex digits of its digest; no tenant name is printed.
 */
export function stateLine(result: RolloutResult): string {
  // The first 12 hex digits of the digest, without its `sha256:` prefix: the host's pattern.
  const release =
    result.release === null ? '-' : result.release.replace(/^sha256:/, '').slice(0, 12);
  return `rollout state=${result.state} reason=${result.reason ?? '-'} moved=${String(result.moved)} skipped=${String(result.skipped.length)} release=${release}`;
}

/** A pass's input, plus the paid tenants left out of its sites for having no image digest. */
export interface LoggedPassInput {
  readonly now: number;
  readonly sites: readonly RolloutSite[];
  readonly settings: RolloutSettings;
  readonly leftOut?: readonly string[];
}

/** Counts each left-out tenant as skipped, so the state line and the counts report it. */
function withLeftOut(result: RolloutResult, input: LoggedPassInput): RolloutResult {
  if (!input.settings.enabled || input.leftOut === undefined) return result;
  const left = input.leftOut.map((slug) => ({ slug, reason: 'no-first-digest' }));
  return { ...result, skipped: [...result.skipped, ...left] };
}

/**
 * One pass, logged: the host line, then the pass's counts as one JSON line. A pass that throws is a
 * stop for reason `pass-error`, never an unhandled error in the run. With the rollout off nothing is
 * printed and nothing is read.
 */
export async function runLoggedRolloutPass(
  input: LoggedPassInput,
  ports: RolloutPorts,
  write: (line: string) => void,
  writeMetrics?: (result: RolloutResult, nowSeconds: number) => void
): Promise<RolloutResult> {
  const counts = emptyCounts();
  let result: RolloutResult;
  try {
    result = await runRolloutPass(input, ports);
  } catch (e) {
    const reason = e instanceof RolloutSettingsProblem ? e.reason : 'pass-error';
    result = { state: 'stopped', reason, site: null, moved: 0, skipped: [], release: null };
  }
  result = withLeftOut(result, input);
  countResult(counts, result);
  if (input.settings.enabled) {
    write(stateLine(result));
    write(JSON.stringify({ rollout_counts: counts }));
    writeMetrics?.(result, input.now / 1000);
  }
  return result;
}

/**
 * `--rollout`: the pass alone, with no approval. Prints the one `rollout state=` line and nothing
 * else. A pass that throws is a stop for its own word (`pass-error`, or the settings word), never an
 * unhandled error.
 */
export async function runRolloutOnly(
  input: LoggedPassInput,
  ports: RolloutPorts,
  write: (line: string) => void,
  writeMetrics?: (result: RolloutResult, nowSeconds: number) => void
): Promise<RolloutResult> {
  let result: RolloutResult;
  try {
    result = await runRolloutPass(input, ports);
  } catch (e) {
    const reason = e instanceof RolloutSettingsProblem ? e.reason : 'pass-error';
    result = { state: 'stopped', reason, site: null, moved: 0, skipped: [], release: null };
  }
  result = withLeftOut(result, input);
  write(stateLine(result));
  writeMetrics?.(result, input.now / 1000);
  return result;
}

/** The state the pass writes to, for the rollout's own ports. */
export function rolloutPorts(input: {
  readonly host: RolloutHost;
  readonly state: StateStore;
  readonly now: () => string;
  readonly newestRelease: () => Promise<TableRelease | null>;
  readonly stateFileProblem: () => Promise<string | undefined>;
  readonly keysProblem: () => Promise<string | undefined>;
}): RolloutPorts {
  return {
    host: input.host,
    state: input.state,
    now: input.now,
    newestRelease: input.newestRelease,
    writerProblem: input.stateFileProblem,
    keysProblem: input.keysProblem,
  };
}

/** How long an unhealthy move is given after its deploy ended, before it goes back (20 minutes). */
const GO_BACK_AFTER_MS = 20 * 60 * 1000;

/**
 * The settings a switched-on rollout gives the table. The one timing: how long an unhealthy move, or
 * a sick go-back, is given (from when its deploy ended) before the rule goes back or stops.
 */
export function rolloutSettings(): RolloutSettings {
  return { enabled: true, goBackAfterMs: GO_BACK_AFTER_MS };
}
