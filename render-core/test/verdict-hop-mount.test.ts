/**
 * The hop volume's mount. The verdict host end's inbound socket lives in its
 * own subpath of one machine-level volume, and the sidecar is given the
 * machine's hop group as a supplementary group. Only the sidecar may hold any
 * of that, and only its own subpath. See `src/compose.md#the-hop-socket`.
 *
 * Each refusal below is a red case: a rendered stack with exactly one widening
 * is refused by `assertRuntimePosture`, and the unmodified render is green.
 */
import { describe, expect, it } from 'vitest';
import type { Port, PrivateIpV4, Slug, TenantUid } from '../src/brand.js';
import type { ComposeStackArgs } from '../src/compose.js';
import {
  VERDICT_HOP_MOUNT_PATH,
  VERDICT_HOP_SOCKET_PATH,
  VERDICT_HOP_VOLUME,
  VERDICT_HOST_SERVICE,
  assertRuntimePosture,
  composeDocument,
} from '../src/compose.js';
import { verdictVolumeName } from '../src/naming.js';
import type { YamlValue } from '../src/yaml.js';

const SLUG = 'acme' as Slug;
const UID = 30123 as TenantUid;
const HOP_GID = 30900;

const baseArgs: ComposeStackArgs = {
  kind: 'tenant',
  slug: SLUG,
  uid: UID,
  appHostPrivateIp: '10.20.1.50' as PrivateIpV4,
  ports: { a: 3101 as Port, b: 3102 as Port, health: 3103 as Port },
  environment: { url: 'https://blog.acme.example' },
  limits: {
    tmpfsSize: '128m',
    themeCompressedBytes: 1,
    themeEntryUncompressedBytes: 1,
    themeTotalUncompressedBytes: 1,
    edgeRequestBodyMaxSize: '64MiB',
    memoryLimit: '640m',
  },
  caps: { cpus: '1.0', cpuShares: 512, pidsLimit: 256, nofile: 4096 },
  dataMount: null,
  mailNetwork: null,
  verdictVolume: verdictVolumeName(SLUG),
  verdictHopGid: HOP_GID,
};

type Doc = Record<string, YamlValue>;
type Service = Record<string, YamlValue>;

const servicesOf = (document: Doc): Record<string, Service> =>
  document.services as Record<string, Service>;

const clone = (document: Doc): Doc => JSON.parse(JSON.stringify(document)) as Doc;

// The sidecar's own hop mount, as composeDocument renders it.
const OWN_HOP_MOUNT = {
  type: 'volume',
  source: VERDICT_HOP_VOLUME,
  target: VERDICT_HOP_MOUNT_PATH,
  volume: { subpath: `slot-${UID}` },
};

const real = composeDocument(baseArgs);

function refuses(mutate: (document: Doc) => void, message: RegExp): void {
  const document = clone(real);
  mutate(document);
  expect(() => assertRuntimePosture(document, '10.20.1.50')).toThrow(message);
}

describe('the hop mount on the verdict host end', () => {
  it("mounts exactly the slot's own subpath of the hop volume, at the hop path", () => {
    const sidecar = servicesOf(real)[VERDICT_HOST_SERVICE];
    expect(sidecar.volumes).toContainEqual(OWN_HOP_MOUNT);
    expect(
      (sidecar.volumes as YamlValue[]).filter(
        (volume) => (volume as Doc).source === VERDICT_HOP_VOLUME
      )
    ).toHaveLength(1);
  });

  it('gives the sidecar its hop group as its only supplementary group', () => {
    const sidecar = servicesOf(real)[VERDICT_HOST_SERVICE];
    expect(sidecar.group_add).toEqual([String(HOP_GID)]);
    expect(sidecar.environment).toMatchObject({
      VERDICT_HOST_INBOUND_SOCKET: VERDICT_HOP_SOCKET_PATH,
      VERDICT_HOST_HOP_GID: String(HOP_GID),
    });
  });

  it('keeps the sidecar on no network, as before', () => {
    expect(servicesOf(real)[VERDICT_HOST_SERVICE].network_mode).toBe('none');
  });

  it('declares the hop volume external, and mounts it into no Ghost service', () => {
    expect(real.volumes).toMatchObject({ [VERDICT_HOP_VOLUME]: { external: true } });
    for (const colour of ['ghost-a', 'ghost-b']) {
      const service = servicesOf(real)[colour];
      expect(JSON.stringify(service.volumes)).not.toContain(VERDICT_HOP_VOLUME);
      expect(JSON.stringify(service.volumes)).not.toContain(VERDICT_HOP_MOUNT_PATH);
      expect(service).not.toHaveProperty('group_add');
    }
  });

  it('passes the posture check as rendered', () => {
    expect(() => assertRuntimePosture(real, '10.20.1.50')).not.toThrow();
  });

  it('refuses to render a verdict volume with no hop group', () => {
    expect(() => composeDocument({ ...baseArgs, verdictHopGid: null })).toThrow(/verdictHopGid/);
    const { verdictHopGid: _gid, ...withoutGid } = baseArgs;
    expect(() => composeDocument(withoutGid)).toThrow(/verdictHopGid/);
  });

  it('renders no hop volume and no hop group when there is no verdict volume', () => {
    const { verdictVolume: _volume, verdictHopGid: _gid, ...rest } = baseArgs;
    const document = composeDocument(rest);
    expect(document.volumes).not.toHaveProperty(VERDICT_HOP_VOLUME);
    expect(servicesOf(document)).not.toHaveProperty(VERDICT_HOST_SERVICE);
  });

  describe('SABOTAGE: each widening of the hop mount is refused', () => {
    it('refuses a Ghost that mounts the hop volume by its source name', () => {
      for (const colour of ['ghost-a', 'ghost-b']) {
        refuses(
          (document) => {
            const volumes = servicesOf(document)[colour].volumes as YamlValue[];
            servicesOf(document)[colour].volumes = [...volumes, `${VERDICT_HOP_VOLUME}:/elsewhere`];
          },
          new RegExp(`service "${colour}": must not mount the verdict hop volume`)
        );
      }
    });

    it('refuses a Ghost that mounts a host-local path at the hop path', () => {
      refuses((document) => {
        const volumes = servicesOf(document)['ghost-a'].volumes as YamlValue[];
        servicesOf(document)['ghost-a'].volumes = [
          ...volumes,
          `ghost-acme-scratch:${VERDICT_HOP_MOUNT_PATH}`,
        ];
      }, /service "ghost-a": must not mount the verdict hop volume/);
    });

    it('refuses a Ghost that mounts the hop volume in long syntax', () => {
      refuses((document) => {
        const volumes = servicesOf(document)['ghost-a'].volumes as YamlValue[];
        servicesOf(document)['ghost-a'].volumes = [...volumes, OWN_HOP_MOUNT];
      }, /service "ghost-a": mounts/);
    });

    it('refuses a Ghost that holds a supplementary group', () => {
      refuses((document) => {
        servicesOf(document)['ghost-a'].group_add = [String(HOP_GID)];
      }, /service "ghost-a": must not set `group_add`/);
    });

    it("refuses a sidecar that mounts another slot's subpath", () => {
      refuses((document) => {
        const sidecar = servicesOf(document)[VERDICT_HOST_SERVICE];
        sidecar.volumes = [
          ...(sidecar.volumes as YamlValue[]).slice(0, 2),
          { ...OWN_HOP_MOUNT, volume: { subpath: 'slot-30999' } },
        ];
      }, /service "verdict-host": must mount the hop volume exactly once/);
    });

    it('refuses a sidecar that mounts the whole hop volume with no subpath', () => {
      refuses((document) => {
        const sidecar = servicesOf(document)[VERDICT_HOST_SERVICE];
        sidecar.volumes = [
          ...(sidecar.volumes as YamlValue[]).slice(0, 2),
          { type: 'volume', source: VERDICT_HOP_VOLUME, target: VERDICT_HOP_MOUNT_PATH },
        ];
      }, /service "verdict-host": must mount the hop volume exactly once/);
    });

    it('refuses a sidecar whose group_add is not exactly its hop group', () => {
      refuses((document) => {
        servicesOf(document)[VERDICT_HOST_SERVICE].group_add = ['0'];
      }, /service "verdict-host": must have `group_add` set to exactly its hop group/);
      refuses((document) => {
        servicesOf(document)[VERDICT_HOST_SERVICE].group_add = [String(HOP_GID), '0'];
      }, /service "verdict-host": must have `group_add` set to exactly its hop group/);
    });

    it('refuses a sidecar whose inbound socket is not the one its hop subpath holds', () => {
      refuses((document) => {
        servicesOf(document)[VERDICT_HOST_SERVICE].environment = {
          ...(servicesOf(document)[VERDICT_HOST_SERVICE].environment as Service),
          VERDICT_HOST_INBOUND_SOCKET: '/var/lib/verdict-hop/other.sock',
        };
      }, /service "verdict-host": must be given its inbound socket/);
    });

    it('refuses a sidecar given no hop group in its environment', () => {
      refuses((document) => {
        const environment = servicesOf(document)[VERDICT_HOST_SERVICE].environment as Service;
        delete environment.VERDICT_HOST_HOP_GID;
      }, /service "verdict-host": must be given its hop group/);
    });

    it('refuses a hop volume declared with no sidecar to use it', () => {
      refuses((document) => {
        delete servicesOf(document)[VERDICT_HOST_SERVICE];
      }, /volume "verdict-hop": declared with no `verdict-host` service/);
    });
  });
});
