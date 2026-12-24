import type { StateStore } from './executePorts.js';
import type { RegisterEntry, TenantRegisterReader } from './ports.js';
import { RunConfigError } from './runConfig.js';
import type { ProofObjectStore } from './offlineProof.js';
import { readNewestRelease } from './releaseSource.js';
import type { KeyObject } from 'node:crypto';
import type { NextMoveSettings, Release } from './nextMove.js';
import { DEPLOY_ACCOUNT, TENANT_IMAGE } from './slotDeployHost.js';
import type { SlotKeys } from './slotKeys.js';
import type { SshEntryReply } from './sshEntryTransport.js';
import {
  runRolloutPass,
  type RolloutHost,
  type RolloutPorts,
  type RolloutResult,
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
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The sites in their configured order. A slug the register does not know refuses to start: the
 * error names the slugs, never a tenant's id or name.
 */
export async function resolveRolloutSites(
  register: ListableRegister,
  slugs: readonly string[]
): Promise<RolloutSite[]> {
  const entries = await register.list();
  const unknown = slugs.filter((slug) => !entries.some((e) => e.slug === slug));
  if (unknown.length > 0) {
    throw new RunConfigError([
      `rollout.sites names a slug the register does not know: ${unknown.join(', ')}`,
    ]);
  }
  return slugs.map((slug) => {
    const entry = entries.find((e) => e.slug === slug) as RegisterEntry;
    return {
      slug,
      tenantId: entry.tenantId,
      ...(entry.imageDigest !== undefined && { firstDigest: entry.imageDigest }),
    };
  });
}

/** What the pass needs from the ssh transport: the status verb's reply, and the deploy command's exit code. */
export interface RolloutTransport {
  send(verb: string, slug: string): Promise<SshEntryReply>;
  deploy(keyFile: string, user: string, image: string): Promise<number>;
}

/**
 * The rollout's host over ssh. `status` is the host's status reply (the `health=` and `running=`
 * lines are read by the pass). `deploy` is the slot's own forced deploy command with the tenant
 * image pinned by digest; it is the same call the first deploy makes.
 */
export function sshRolloutHost(
  transport: RolloutTransport,
  keys: Pick<SlotKeys, 'privateKeyPath'>
): RolloutHost {
  return {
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
): () => Promise<Release | null> {
  return async () => {
    const reading = await readNewestRelease({ store, trustedKeys, now: new Date(now()) });
    if (reading.kind !== 'offer') return null;
    return {
      digest: reading.release.digest,
      version: reading.release.ghostVersion,
      releasedAt: Date.parse(reading.release.acceptedAt),
    };
  };
}

/** The counters one pass adds to, as its log line. They start at zero each run: a log reader sums them. */
export interface RolloutCounts {
  rollout_moves_total: number;
  rollout_sent_back_total: number;
  rollout_stopped_total: Record<string, number>;
  /** 1 when this pass stopped, 0 otherwise. */
  rollout_stopped: 0 | 1;
}

export function emptyCounts(): RolloutCounts {
  return {
    rollout_moves_total: 0,
    rollout_sent_back_total: 0,
    rollout_stopped_total: {},
    rollout_stopped: 0,
  };
}

/**
 * One decision as one JSON line: the site, the digests it moved from and to, and why. Digests are
 * `sha256:` values; the only name in a line is the site's slug.
 */
export function decisionLine(result: RolloutResult): string {
  switch (result.kind) {
    case 'idle':
      return JSON.stringify({ rollout: { decision: 'idle', why: 'nothing-to-move' } });
    case 'wait':
      return JSON.stringify({
        rollout: { decision: 'wait', site: result.site, why: 'waiting-for-health' },
      });
    case 'moved':
      return JSON.stringify({
        rollout: {
          decision: 'move',
          site: result.site,
          from: result.from,
          to: result.digest,
          why: 'next-in-order',
        },
      });
    case 'sent-back':
      return JSON.stringify({
        rollout: {
          decision: 'send-back',
          site: result.site,
          from: result.from,
          to: result.digest,
          why: 'unhealthy-after-move',
        },
      });
    case 'stop':
      return JSON.stringify({
        rollout: { decision: 'stop', site: result.site, why: result.reason },
      });
  }
}

/** Adds one pass's result to the counts. A stop sets the gauge; any other result clears it. */
export function countResult(counts: RolloutCounts, result: RolloutResult): void {
  counts.rollout_stopped = result.kind === 'stop' ? 1 : 0;
  if (result.kind === 'moved') counts.rollout_moves_total += 1;
  if (result.kind === 'sent-back') counts.rollout_sent_back_total += 1;
  if (result.kind === 'stop') {
    counts.rollout_stopped_total[result.reason] =
      (counts.rollout_stopped_total[result.reason] ?? 0) + 1;
  }
}

/**
 * One pass, logged: a decision line, then the pass's counts as one line. A pass that throws is a
 * stop for reason `pass-error`, never an unhandled error in the run.
 */
export async function runLoggedRolloutPass(
  input: {
    readonly now: number;
    readonly sites: readonly RolloutSite[];
    readonly settings: NextMoveSettings;
  },
  ports: RolloutPorts,
  write: (line: string) => void
): Promise<RolloutResult> {
  const counts = emptyCounts();
  let result: RolloutResult;
  try {
    result = await runRolloutPass(input, ports);
  } catch {
    result = { kind: 'stop', reason: 'pass-error', site: null };
  }
  countResult(counts, result);
  write(decisionLine(result));
  write(JSON.stringify({ rollout_counts: counts }));
  return result;
}

/** The state the pass writes to, for the rollout's own ports. */
export function rolloutPorts(input: {
  readonly host: RolloutHost;
  readonly state: StateStore;
  readonly now: () => string;
  readonly newestRelease: () => Promise<Release | null>;
  readonly stateFileProblem: () => Promise<string | undefined>;
}): RolloutPorts {
  return {
    host: input.host,
    state: input.state,
    now: input.now,
    newestRelease: input.newestRelease,
    writerProblem: input.stateFileProblem,
  };
}

/** The settings a switched-on rollout gives the rule. */
export function rolloutSettings(config: {
  readonly waitMs: number;
  readonly maxHealthAgeMs: number;
}): NextMoveSettings {
  return { enabled: true, waitMs: config.waitMs, maxHealthAgeMs: config.maxHealthAgeMs };
}
