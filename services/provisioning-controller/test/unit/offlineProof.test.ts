import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PermanentStepError } from '../../src/index.js';
import {
  SshEntryTransport,
  SshTransportRefusedError,
  invalidSshSettings,
} from '../../src/sshEntryTransport.js';
import {
  ATTESTATIONS_PREFIX,
  HostProofRefusedError,
  MAX_PROOF_REQUEST_BYTES,
  ProofRefusedError,
  SlotDeployHost,
  TENANT_IMAGE,
  proofRequestBody,
  readOfflineProof,
  type HostEntryPoint,
  type ProofObjectStore,
  type StepRequest,
} from '../../src/index.js';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const MANIFEST = Buffer.from(
  '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}'
);
const DIGEST_HEX = sha(MANIFEST);
const DIGEST = `sha256:${DIGEST_HEX}`;
const IMAGE = `${TENANT_IMAGE}@${DIGEST}`;
const BUNDLE = Buffer.from(
  '{"mediaType":"application/vnd.dev.sigstore.bundle+json;version=0.3"}\n'
);
const MANIFEST_KEY = `${ATTESTATIONS_PREFIX}${DIGEST_HEX}/manifest.${sha(MANIFEST)}.json`;
const BUNDLE_KEY = `${ATTESTATIONS_PREFIX}${DIGEST_HEX}/bundle.${sha(BUNDLE)}.jsonl`;
const INDEX_KEY = `${ATTESTATIONS_PREFIX}index/v1.2.3-${DIGEST_HEX}.json`;

function indexBody(
  over: { digest?: string; manifestKey?: string; bundleSha?: string } = {}
): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: 'release-attestation-index/v1',
      ghostVersion: 'v1.2.3',
      images: {
        'ghost-tenant': {
          digest: over.digest ?? DIGEST,
          objects: [
            { key: over.manifestKey ?? MANIFEST_KEY, sha256: sha(MANIFEST) },
            { key: BUNDLE_KEY, sha256: over.bundleSha ?? sha(BUNDLE) },
          ],
        },
      },
    })
  );
}

/** An in-memory store: the objects a test puts in it, and the sizes the controller asks for. */
function store(objects: Record<string, Buffer>): ProofObjectStore {
  return {
    list: async (prefix) => Object.keys(objects).filter((k) => k.startsWith(prefix)),
    size: async (key) => {
      const b = objects[key];
      if (b === undefined) throw new Error('no such object');
      return b.length;
    },
    get: async (key) => {
      const b = objects[key];
      if (b === undefined) throw new Error('no such object');
      return b;
    },
  };
}

const good = (): Record<string, Buffer> => ({
  [INDEX_KEY]: indexBody(),
  [MANIFEST_KEY]: MANIFEST,
  [BUNDLE_KEY]: BUNDLE,
});

async function refusalOf(p: Promise<unknown>): Promise<string> {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ProofRefusedError);
  return (error as ProofRefusedError).reason;
}

describe('readOfflineProof', () => {
  it('reads the manifest and bundle the index names, for the exact digest', async () => {
    const proof = await readOfflineProof(store(good()), DIGEST);
    expect(proof.manifest.equals(MANIFEST)).toBe(true);
    expect(proof.bundle.equals(BUNDLE)).toBe(true);
  });

  it('refuses a missing proof by name', async () => {
    expect(await refusalOf(readOfflineProof(store({}), DIGEST))).toBe('proof-missing');
  });

  it('refuses two indexes for one digest as ambiguous', async () => {
    const s = good();
    s[`${ATTESTATIONS_PREFIX}index/v1.2.4-${DIGEST_HEX}.json`] = indexBody();
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-ambiguous');
  });

  it('refuses an index that names another digest', async () => {
    const s = good();
    s[INDEX_KEY] = indexBody({ digest: `sha256:${'ab'.repeat(32)}` });
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-digest');
  });

  it('refuses an object larger than the limit, before fetching it', async () => {
    const s = good();
    s[MANIFEST_KEY] = Buffer.alloc(64 * 1024 + 1, 0x20);
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-too-large');
  });

  it('refuses an object whose bytes do not hash to the index sha256', async () => {
    const s = good();
    s[BUNDLE_KEY] = Buffer.from('tampered\n');
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-mismatch');
  });

  it('refuses a manifest whose sha256 is not the digest', async () => {
    const other = Buffer.from('{"other":true}');
    const key = `${ATTESTATIONS_PREFIX}${DIGEST_HEX}/manifest.${sha(other)}.json`;
    const s = good();
    delete s[MANIFEST_KEY];
    s[key] = other;
    s[INDEX_KEY] = Buffer.from(
      JSON.stringify({
        schema: 'release-attestation-index/v1',
        ghostVersion: 'v1.2.3',
        images: {
          'ghost-tenant': {
            digest: DIGEST,
            objects: [
              { key, sha256: sha(other) },
              { key: BUNDLE_KEY, sha256: sha(BUNDLE) },
            ],
          },
        },
      })
    );
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-digest');
  });

  it('refuses an index of another schema as an index problem', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.from('{"schema":"other","images":{}}');
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-index');
  });

  it('refuses an index larger than the limit, before reading it', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.alloc(64 * 1024 + 1, 0x20);
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-too-large');
  });

  it('refuses an index that is not JSON as an index problem', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.from('not json');
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-index');
  });

  it('refuses an index with no tenant image entry as a digest problem', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.from(
      JSON.stringify({ schema: 'release-attestation-index/v1', images: {} })
    );
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-digest');
  });

  it('refuses an index whose objects are not a list as an index problem', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.from(
      JSON.stringify({
        schema: 'release-attestation-index/v1',
        images: { 'ghost-tenant': { digest: DIGEST, objects: 'nope' } },
      })
    );
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-index');
  });

  it('refuses an index entry with no key string as an index problem', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.from(
      JSON.stringify({
        schema: 'release-attestation-index/v1',
        images: { 'ghost-tenant': { digest: DIGEST, objects: [{ sha256: sha(MANIFEST) }] } },
      })
    );
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-index');
  });

  it('refuses a digest whose index lists no manifest for it as missing', async () => {
    const s = good();
    s[INDEX_KEY] = Buffer.from(
      JSON.stringify({
        schema: 'release-attestation-index/v1',
        images: {
          'ghost-tenant': {
            digest: DIGEST,
            objects: [{ key: BUNDLE_KEY, sha256: sha(BUNDLE) }],
          },
        },
      })
    );
    expect(await refusalOf(readOfflineProof(store(s), DIGEST))).toBe('proof-missing');
  });
});

describe('proofRequestBody (the host parser rules, copied)', () => {
  // A copy of the host's rules in branchleft_tenant_entry.py: exactly three keys, the image as a
  // digest-pinned tenant reference, base64 parts that decode strictly and are not empty, the
  // manifest's sha256 equal to the digest, and at most MAX_PAYLOAD (64 KiB) of JSON on stdin.
  const HOST_IMAGE = /^ghcr\.io\/branchleft\/ghost-tenant@sha256:[0-9a-f]{64}$/;
  const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  function hostAccepts(text: string): boolean {
    if (Buffer.byteLength(text, 'utf8') > 64 * 1024) return false;
    const payload = JSON.parse(text) as Record<string, unknown>;
    if (Object.keys(payload).sort().join(',') !== 'bundle,image,manifest') return false;
    if (typeof payload['image'] !== 'string' || !HOST_IMAGE.test(payload['image'])) return false;
    const parts = ['manifest', 'bundle'].map((k) => payload[k]);
    if (!parts.every((p) => typeof p === 'string' && p !== '' && B64.test(p))) return false;
    const manifest = Buffer.from(parts[0] as string, 'base64');
    return sha(manifest) === payload['image'].slice(-64);
  }

  it('builds exactly the request the host accepts', () => {
    expect(hostAccepts(proofRequestBody(IMAGE, { manifest: MANIFEST, bundle: BUNDLE }))).toBe(true);
  });

  it('refuses a proof too large for the host, before anything is sent', () => {
    const big = { manifest: MANIFEST, bundle: Buffer.alloc(MAX_PROOF_REQUEST_BYTES, 0x61) };
    expect(() => proofRequestBody(IMAGE, big)).toThrow(ProofRefusedError);
  });
});

describe('SlotDeployHost offline proof', () => {
  const KEY = '/var/lib/controller/slot-keys/slot-one.key';
  const firstDeploy = (): StepRequest => ({
    key: 't/first-deploy',
    id: 'first-deploy',
    idempotencyKey: 't/first-deploy@d',
    inputs: { slot: 'slot-one', imageDigest: DIGEST },
  });

  function host(
    objects: Record<string, Buffer>,
    reply: { code: number; stdout: string; stderr?: string }
  ) {
    const deploys: string[] = [];
    const proofs: string[] = [];
    const fallback: HostEntryPoint = { run: async () => undefined };
    const h = new SlotDeployHost({
      keys: { privateKeyPath: async () => KEY },
      fallback,
      offlineAttestation: {
        store: store(objects),
        transport: {
          prefetchWithProof: async (slug, image, proof) => {
            proofs.push(`${slug} ${image} ${String(proof.manifest.length)}`);
            return { code: reply.code, stdout: reply.stdout, stderr: reply.stderr ?? '' };
          },
        },
      },
      transport: {
        deploy: async (_k, _u, image) => {
          deploys.push(image);
          return 0;
        },
        statusWithImage: async () => ({ code: 0, stdout: '', stderr: '' }),
        prefetch: async () => ({ code: 0, stdout: '', stderr: '' }),
      },
    });
    return { h, deploys, proofs };
  }

  it('is off without the option: reads nothing and deploys as before', async () => {
    const fallback: HostEntryPoint = { run: async () => undefined };
    const deploys: string[] = [];
    const h = new SlotDeployHost({
      keys: { privateKeyPath: async () => KEY },
      fallback,
      transport: {
        deploy: async (_k, _u, image) => {
          deploys.push(image);
          return 0;
        },
        statusWithImage: async () => ({ code: 0, stdout: '', stderr: '' }),
        prefetch: async () => ({ code: 0, stdout: '', stderr: '' }),
      },
    });
    await h.run(firstDeploy());
    expect(deploys).toEqual([IMAGE]);
  });

  it('refuses a missing proof before any host call or deploy', async () => {
    const { h, deploys, proofs } = host(
      {},
      { code: 0, stdout: `prefetch=done\nattestation=pass digest=${DIGEST}\n` }
    );
    const error = await h.run(firstDeploy()).catch((e: unknown) => e);
    expect((error as ProofRefusedError).reason).toBe('proof-missing');
    expect(proofs).toEqual([]);
    expect(deploys).toEqual([]);
  });

  it('refuses a proof for another digest before any host call or deploy', async () => {
    const s = good();
    s[INDEX_KEY] = indexBody({ digest: `sha256:${'ef'.repeat(32)}` });
    const { h, deploys, proofs } = host(s, {
      code: 0,
      stdout: `prefetch=done\nattestation=pass digest=${DIGEST}\n`,
    });
    const error = await h.run(firstDeploy()).catch((e: unknown) => e);
    expect((error as ProofRefusedError).reason).toBe('proof-digest');
    expect(proofs).toEqual([]);
    expect(deploys).toEqual([]);
  });

  it('refuses a host that did not pass the proof, by its own word, before any deploy', async () => {
    const { h, deploys, proofs } = host(good(), {
      code: 1,
      stdout: '',
      stderr: 'refused: proof-verify\n',
    });
    const error = await h.run(firstDeploy()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostProofRefusedError);
    expect((error as HostProofRefusedError).reason).toBe('proof-verify');
    expect(proofs).toHaveLength(1);
    expect(deploys).toEqual([]);
  });

  it('retries, and does not deploy, when the host fails to confirm', async () => {
    const { h, deploys } = host(good(), { code: 4, stdout: 'failed: pull\n' });
    const error = await h.run(firstDeploy()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(HostProofRefusedError);
    expect(deploys).toEqual([]);
  });

  it('refuses prefetch=done alone: the host must print attestation=pass for the digest', async () => {
    const { h, deploys } = host(good(), { code: 0, stdout: 'prefetch=done\n' });
    const error = await h.run(firstDeploy()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermanentStepError);
    expect((error as Error).message).toContain('attestation=pass');
    expect(deploys).toEqual([]);
  });

  it('refuses a pass line for another digest', async () => {
    const other = `sha256:${'ef'.repeat(32)}`;
    const { h, deploys } = host(good(), {
      code: 0,
      stdout: `prefetch=done\nattestation=pass digest=${other}\n`,
    });
    await expect(h.run(firstDeploy())).rejects.toBeInstanceOf(PermanentStepError);
    expect(deploys).toEqual([]);
  });

  it('deploys only after the host confirms prefetch=done for the proof', async () => {
    const { h, deploys, proofs } = host(good(), {
      code: 0,
      stdout: `prefetch=done\nattestation=pass digest=${DIGEST}\n`,
    });
    await h.run(firstDeploy());
    expect(proofs).toEqual([`slot-one ${IMAGE} ${String(MANIFEST.length)}`]);
    expect(deploys).toEqual([IMAGE]);
  });
});

describe('offlineAttestation settings are checked by name', () => {
  const base = {
    keyFile: '/etc/controller/entry_key',
    knownHostsFile: '/etc/controller/known_hosts',
    jumpHops: [],
    target: { user: 'tenant-entry', host: 'app1.example.test' },
  };
  const attestation = {
    endpoint: 'https://objects.example.test',
    bucket: 'release-records',
    region: 'eu-west-2',
    credentialsFile: '/etc/controller/reader.cred',
  };

  it('accepts a well-formed section and names each bad field', () => {
    expect(invalidSshSettings({ ...base, offlineAttestation: attestation })).toEqual([]);
    expect(
      invalidSshSettings({
        ...base,
        offlineAttestation: 'nope' as unknown as typeof attestation,
      })
    ).toEqual(['offlineAttestation']);
    expect(
      invalidSshSettings({
        ...base,
        offlineAttestation: { ...attestation, endpoint: 'http://objects.example.test' },
      })
    ).toEqual(['offlineAttestation.endpoint']);
    expect(
      invalidSshSettings({
        ...base,
        offlineAttestation: { ...attestation, bucket: 'Release_Records' },
      })
    ).toEqual(['offlineAttestation.bucket']);
    expect(
      invalidSshSettings({
        ...base,
        offlineAttestation: { ...attestation, region: 'EU WEST' },
      })
    ).toEqual(['offlineAttestation.region']);
    expect(
      invalidSshSettings({
        ...base,
        offlineAttestation: { ...attestation, credentialsFile: '/etc/controller/../shadow' },
      })
    ).toEqual(['offlineAttestation.credentialsFile']);
  });
});

describe('SshEntryTransport.prefetchWithProof refuses before any process starts', () => {
  const config = {
    keyFile: '/etc/controller/entry_key',
    knownHostsFile: '/etc/controller/known_hosts',
    jumpHops: [],
    target: { user: 'tenant-entry', host: 'app1.example.test' },
  };
  const proof = { manifest: MANIFEST, bundle: BUNDLE };

  it('refuses when the host does not accept the prefetch verb', async () => {
    const t = new SshEntryTransport(config, process.env, ['status']);
    await expect(t.prefetchWithProof('slot-one', IMAGE, proof)).rejects.toBeInstanceOf(
      SshTransportRefusedError
    );
  });

  it('refuses a slot name that is not valid', async () => {
    const t = new SshEntryTransport(config);
    await expect(t.prefetchWithProof('Bad Slot', IMAGE, proof)).rejects.toBeInstanceOf(
      SshTransportRefusedError
    );
  });

  it('refuses an image that is not digest-pinned', async () => {
    const t = new SshEntryTransport(config);
    await expect(t.prefetchWithProof('slot-one', 'tenant:latest', proof)).rejects.toBeInstanceOf(
      SshTransportRefusedError
    );
  });

  it('refuses a proof too large for the host, before a process starts', async () => {
    const t = new SshEntryTransport(config);
    const big = { manifest: MANIFEST, bundle: Buffer.alloc(MAX_PROOF_REQUEST_BYTES, 1) };
    await expect(t.prefetchWithProof('slot-one', IMAGE, big)).rejects.toBeInstanceOf(
      ProofRefusedError
    );
  });
});
