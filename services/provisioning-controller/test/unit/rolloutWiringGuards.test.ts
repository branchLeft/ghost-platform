import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ATTESTATIONS_PREFIX, type ProofObjectStore } from '../../src/offlineProof.js';
import { parseRolloutConfig } from '../../src/rolloutConfig.js';
import {
  countResult,
  emptyCounts,
  newestReleaseFrom,
  resolveRolloutSites,
  rolloutPorts,
  rolloutSettings,
  runLoggedRolloutPass,
  runRolloutOnly,
  RolloutSettingsProblem,
  sshRolloutHost,
  type ListableRegister,
  type RolloutTransport,
} from '../../src/rolloutWiring.js';
import type { RegisterEntry } from '../../src/ports.js';
import type {
  RolloutResult,
  RolloutPorts,
  RolloutSettings,
  RolloutSite,
} from '../../src/siteRollout.js';
import { DEPLOY_ACCOUNT, TENANT_IMAGE } from '../../src/slotDeployHost.js';
import { makeSigner, recordFor, signedRecord } from './releaseRecordHelpers.js';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const F0 = `sha256:${'0'.repeat(64)}`;
const T0 = Date.parse('2026-12-24T09:00:00Z');
const NOW_ISO = '2026-12-24T10:00:00.000Z';

// A proof the offline-proof reader accepts for DIGEST (the same shape its own tests use).
const MANIFEST = Buffer.from(
  '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}'
);
const DIGEST = `sha256:${sha(MANIFEST)}`;
const BUNDLE = Buffer.from(
  '{"mediaType":"application/vnd.dev.sigstore.bundle+json;version=0.3"}\n'
);
const MANIFEST_KEY = `${ATTESTATIONS_PREFIX}${sha(MANIFEST)}/manifest.${sha(MANIFEST)}.json`;
const BUNDLE_KEY = `${ATTESTATIONS_PREFIX}${sha(MANIFEST)}/bundle.${sha(BUNDLE)}.jsonl`;
const INDEX_KEY = `${ATTESTATIONS_PREFIX}index/v1.2.3-${sha(MANIFEST)}.json`;
const INDEX = Buffer.from(
  JSON.stringify({
    schema: 'release-attestation-index/v1',
    ghostVersion: 'v1.2.3',
    images: {
      'ghost-tenant': {
        digest: DIGEST,
        objects: [
          { key: MANIFEST_KEY, sha256: sha(MANIFEST) },
          { key: BUNDLE_KEY, sha256: sha(BUNDLE) },
        ],
      },
    },
  })
);

function proofStore(objects: Record<string, Buffer>): ProofObjectStore {
  return {
    list: async (prefix) => Object.keys(objects).filter((k) => k.startsWith(prefix)),
    size: async (key) => (objects[key] ?? Buffer.alloc(0)).length,
    get: async (key) => {
      const b = objects[key];
      if (b === undefined) throw new Error('no such object');
      return b;
    },
  };
}
const GOOD_PROOFS = proofStore({
  [INDEX_KEY]: INDEX,
  [MANIFEST_KEY]: MANIFEST,
  [BUNDLE_KEY]: BUNDLE,
});
const NO_PROOFS = proofStore({});

/** A transport that records every call and answers with the given replies. */
function transport(replies: {
  send?: { code: number; stdout: string };
  deploy?: number;
  prefetch?: { code: number; stdout: string };
}): RolloutTransport & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    send: async (verb, slug) => {
      calls.push(`${verb} ${slug}`);
      const r = replies.send ?? { code: 0, stdout: '' };
      return { ...r, stderr: '' };
    },
    deploy: async (_key, user, image) => {
      calls.push(`deploy ${user} ${image}`);
      return replies.deploy ?? 0;
    },
    prefetchWithProof: async (slot, image) => {
      calls.push(`prefetch ${slot} ${image}`);
      const r = replies.prefetch ?? { code: 0, stdout: '' };
      return { ...r, stderr: '' };
    },
  };
}

const KEYS = { privateKeyPath: async (slug: string) => `/keys/${slug}` };

describe('sshRolloutHost.prepare: the offline proof, checked before any write', () => {
  it('refuses a digest that is not sha256 with 64 hex digits, and asks the host nothing', async () => {
    const t = transport({});
    const host = sshRolloutHost(t, KEYS, GOOD_PROOFS, true);
    await expect(host.prepare('site-a', 'sha256:xyz')).rejects.toThrow('not sha256');
    expect(t.calls).toEqual([]);
  });

  it('a prefetch that exits non-zero is refused, with its exit code', async () => {
    const t = transport({
      prefetch: { code: 1, stdout: 'prefetch=done\nattestation=pass digest=' + DIGEST },
    });
    const host = sshRolloutHost(t, KEYS, GOOD_PROOFS, true);
    await expect(host.prepare('site-a', DIGEST)).rejects.toThrow('exit 1');
  });

  it('a prefetch that never says prefetch=done is refused', async () => {
    const t = transport({ prefetch: { code: 0, stdout: 'attestation=pass digest=' + DIGEST } });
    const host = sshRolloutHost(t, KEYS, GOOD_PROOFS, true);
    await expect(host.prepare('site-a', DIGEST)).rejects.toThrow('not confirmed');
  });

  it('an attestation that does not pass is refused', async () => {
    const t = transport({
      prefetch: { code: 0, stdout: 'prefetch=done\nattestation=fail digest=' + DIGEST },
    });
    const host = sshRolloutHost(t, KEYS, GOOD_PROOFS, true);
    await expect(host.prepare('site-a', DIGEST)).rejects.toThrow('not confirmed');
  });

  it('an attestation that passes for another digest is refused', async () => {
    const other = `sha256:${'e'.repeat(64)}`;
    const t = transport({
      prefetch: { code: 0, stdout: 'prefetch=done\nattestation=pass digest=' + other },
    });
    const host = sshRolloutHost(t, KEYS, GOOD_PROOFS, true);
    await expect(host.prepare('site-a', DIGEST)).rejects.toThrow('not confirmed');
  });

  it('a confirmed prefetch of the pinned image resolves, with CRLF line ends read too', async () => {
    const t = transport({
      prefetch: { code: 0, stdout: 'prefetch=done\r\nattestation=pass digest=' + DIGEST + '\r\n' },
    });
    const host = sshRolloutHost(t, KEYS, GOOD_PROOFS, true);
    await expect(host.prepare('site-a', DIGEST)).resolves.toBeUndefined();
    expect(t.calls).toEqual([`prefetch site-a ${TENANT_IMAGE}@${DIGEST}`]);
  });
});

describe('sshRolloutHost.status and deploy: a host that answers badly', () => {
  it('a status that exits non-zero is an error the pass reads as unknown', async () => {
    const host = sshRolloutHost(
      transport({ send: { code: 2, stdout: '' } }),
      KEYS,
      NO_PROOFS,
      true
    );
    await expect(host.status('site-a')).rejects.toThrow('exit 2');
  });

  it('a deploy with a digest that is not sha256 is refused before the key is read', async () => {
    const t = transport({});
    const host = sshRolloutHost(t, KEYS, NO_PROOFS, true);
    await expect(host.deploy('site-a', 'sha256:ABC')).rejects.toThrow('not sha256');
    expect(t.calls).toEqual([]);
  });

  it('a deploy the host refuses (non-zero exit) is an error, with its exit code', async () => {
    const t = transport({ deploy: 3 });
    const host = sshRolloutHost(t, KEYS, NO_PROOFS, true);
    await expect(host.deploy('site-a', DIGEST)).rejects.toThrow('exit 3');
    expect(t.calls).toEqual([`deploy ${DEPLOY_ACCOUNT} ${TENANT_IMAGE}@${DIGEST}`]);
  });
});

describe('newestReleaseFrom: the newest accepted release from the release store', () => {
  const signer = makeSigner();
  const now = () => NOW_ISO;

  it('offers nothing when the store holds no record', async () => {
    const offer = newestReleaseFrom(proofStore({}), [signer.publicKey], now);
    expect(await offer()).toBeNull();
  });

  it('offers the signed release with its digest, version and acceptance time; no list means no way back', async () => {
    const digest = `sha256:${'b'.repeat(64)}`;
    const rec = recordFor('v6.85.0', '2026-12-24T09:00:00Z', 'b'.repeat(64));
    const { key, bytes } = signedRecord(signer, rec);
    const offer = newestReleaseFrom(proofStore({ [key]: bytes }), [signer.publicKey], now);
    expect(await offer()).toEqual({
      digest,
      version: 'v6.85.0',
      releasedAt: Date.parse('2026-12-24T09:00:00Z'),
      goesBackTo: [],
    });
  });

  it('passes on the list of digests a release may go back to', async () => {
    const rec = {
      ...recordFor('v6.85.0', '2026-12-24T09:00:00Z', 'b'.repeat(64)),
      goesBackTo: [F0],
    };
    const { key, bytes } = signedRecord(signer, rec);
    const offer = newestReleaseFrom(proofStore({ [key]: bytes }), [signer.publicKey], now);
    expect((await offer())?.goesBackTo).toEqual([F0]);
  });
});

describe('resolveRolloutSites: a register entry with no image digest', () => {
  it('is ready with no first digest: the pass then stops it by name, it never guesses one', async () => {
    const entry = {
      tenantId: 'ta',
      slug: 'site-a',
    } as unknown as RegisterEntry;
    const register: ListableRegister = {
      read: async () => undefined,
      list: async () => [entry],
      paidSlugs: async () => [],
    };
    const [site] = await resolveRolloutSites(register, ['site-a']);
    expect(site).toEqual({ slug: 'site-a', tenantId: 'ta', status: 'ready' });
    expect(site).not.toHaveProperty('firstDigest');
  });
});

describe('parseRolloutConfig: every unusable setting is named by its key', () => {
  it('a rollout that is not an object is named, and nothing is enabled', () => {
    for (const raw of [null, 'on', [], 3]) {
      const problems: string[] = [];
      expect(parseRolloutConfig(raw, problems)).toBeUndefined();
      expect(problems).toEqual(['rollout is not an object']);
    }
  });

  it('an enabled setting that is not true or false is named', () => {
    const problems: string[] = [];
    expect(parseRolloutConfig({ enabled: 'yes' }, problems)).toBeUndefined();
    expect(problems).toEqual(['rollout.enabled is not true or false']);
  });

  it('sites that are not a list of slugs are named, and a slug with a slash is refused', () => {
    for (const sites of ['nope', ['../x'], [1]]) {
      const problems: string[] = [];
      expect(
        parseRolloutConfig({ enabled: true, sites, controllerUid: 1 }, problems)
      ).toBeUndefined();
      expect(problems).toEqual(['rollout.sites is not a list of site slugs']);
    }
  });

  it('an unknown key is named and the rollout does not start', () => {
    const problems: string[] = [];
    expect(
      parseRolloutConfig({ enabled: true, sites: [], controllerUid: 1, extra: 1 }, problems)
    ).toBeUndefined();
    expect(problems).toEqual(['rollout has unknown keys: extra']);
  });

  it('a missing controller uid is named', () => {
    const problems: string[] = [];
    expect(parseRolloutConfig({ enabled: true, sites: ['a'] }, problems)).toBeUndefined();
    expect(problems).toEqual(['rollout.controllerUid is not a whole uid']);
  });
});

describe('the pass that throws: its own word, one state line', () => {
  const SITES: RolloutSite[] = [
    { slug: 'site-a', tenantId: 'ta', status: 'ready', firstDigest: F0 },
  ];
  const SETTINGS: RolloutSettings = { enabled: true, goBackAfterMs: 100 };
  const input = { now: T0, sites: SITES, settings: SETTINGS };
  const portsWith = (writerProblem: () => Promise<string | undefined>): RolloutPorts => ({
    host: { status: async () => '', prepare: async () => {}, deploy: async () => {} },
    state: { readAll: async () => [], append: async () => {} },
    now: () => NOW_ISO,
    newestRelease: async () => null,
    writerProblem,
    keysProblem: async () => undefined,
  });

  it('a RolloutSettingsProblem stops with its own word, in the line and in the counts', async () => {
    const lines: string[] = [];
    const result = await runLoggedRolloutPass(
      input,
      portsWith(async () => {
        throw new RolloutSettingsProblem('rollout-settings');
      }),
      (l) => lines.push(l)
    );
    expect(result.reason).toBe('rollout-settings');
    expect(lines[0]).toBe(
      'rollout state=stopped reason=rollout-settings moved=0 skipped=0 release=-'
    );
    expect(JSON.parse(lines[1] as string)).toEqual({
      rollout_counts: {
        ...emptyCounts(),
        rollout_stopped: 1,
        rollout_stopped_total: { 'rollout-settings': 1 },
      },
    });
  });

  it('any other error stops as pass-error in the logging pass', async () => {
    const result = await runLoggedRolloutPass(
      input,
      portsWith(async () => {
        throw new Error('disk on fire');
      }),
      () => {}
    );
    expect(result).toMatchObject({ state: 'stopped', reason: 'pass-error', moved: 0 });
  });

  it('a RolloutSettingsProblem in the pass alone prints its own word and nothing else', async () => {
    const lines: string[] = [];
    const result = await runRolloutOnly(
      input,
      portsWith(async () => {
        throw new RolloutSettingsProblem('rollout-settings');
      }),
      (l) => lines.push(l)
    );
    expect(result.reason).toBe('rollout-settings');
    expect(lines).toEqual([
      'rollout state=stopped reason=rollout-settings moved=0 skipped=0 release=-',
    ]);
  });
});

describe('countResult: the gauge and the totals', () => {
  const stop = (reason: string): RolloutResult => ({
    state: 'stopped',
    reason,
    site: null,
    moved: 0,
    skipped: [],
    release: null,
  });
  const idle: RolloutResult = {
    state: 'idle',
    reason: null,
    site: null,
    moved: 0,
    skipped: [],
    release: null,
  };

  it('adds each stop to its word, and a pass that is not stopped clears the gauge but keeps the totals', () => {
    const counts = emptyCounts();
    countResult(counts, stop('deploy-failed'));
    countResult(counts, stop('deploy-failed'));
    expect(counts.rollout_stopped).toBe(1);
    expect(counts.rollout_stopped_total).toEqual({ 'deploy-failed': 2 });
    countResult(counts, idle);
    expect(counts.rollout_stopped).toBe(0);
    expect(counts.rollout_stopped_total).toEqual({ 'deploy-failed': 2 });
  });
});

describe('the wiring helpers', () => {
  it('rolloutPorts hands each port to the pass unchanged', () => {
    const host = { status: async () => '', prepare: async () => {}, deploy: async () => {} };
    const state = { readAll: async () => [], append: async () => {} };
    const newestRelease = async () => null;
    const writerProblem = async () => undefined;
    const keysProblem = async () => undefined;
    const ports = rolloutPorts({
      host,
      state,
      now: () => NOW_ISO,
      newestRelease,
      stateFileProblem: writerProblem,
      keysProblem,
    });
    expect(ports.host).toBe(host);
    expect(ports.state).toBe(state);
    expect(ports.now()).toBe(NOW_ISO);
    expect(ports.newestRelease).toBe(newestRelease);
    expect(ports.writerProblem).toBe(writerProblem);
    expect(ports.keysProblem).toBe(keysProblem);
  });

  it('a switched-on rollout gives the table a 20 minute limit', () => {
    expect(rolloutSettings()).toEqual({ enabled: true, goBackAfterMs: 20 * 60 * 1000 });
  });
});
