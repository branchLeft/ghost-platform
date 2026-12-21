import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli.js';
import {
  pickDemoContainer,
  type InspectedContainer,
} from '../../src/containerExport/approvedExport.js';

const RECIPIENT = `age1${'q'.repeat(58)}`;
const HOST = 'demo1.example';
const PREVIOUS_HOST = 'demo1-earlier.example';
const OTHER = `age1${'z'.repeat(58)}`;

const base = [
  '--grant-lane',
  'consented',
  '--grant-reference',
  'consent-1',
  '--descriptor',
  '/d.json',
  '--age-recipient',
  RECIPIENT,
  '--requested-by',
  'promotion-controller',
  '--delivered-to',
  'ops1',
  '--dest-dir',
  '/o',
  '--flag-dir',
  '/f',
  '--audit-log',
  '/a',
  '--loopback-port',
  '18123',
  '--erasure-date',
  '2026-12-27',
];

const approval = [
  '--approval-slug',
  'demo-1',
  '--approval-demo-id',
  'demo-uuid-1',
  '--approval-attempt',
  'attempt-1',
  '--approval-promotion',
  'promo-1',
  '--approval-recipient',
  RECIPIENT,
  '--live-colour',
  'a',
  '--live-hostname',
  HOST,
];

const PICK = {
  demoSlot: 'demo-1',
  demoId: 'demo-uuid-1',
  promotionId: 'promo-1',
  attemptId: 'a',
  recipientKey: RECIPIENT,
};

/** A running container of a demo slot, as `docker inspect` shows it. */
function inspected(
  name: string,
  opts: {
    slug?: string;
    port?: number | null;
    service?: string;
    volume?: string;
    project?: string;
    host?: string;
  } = {}
): InspectedContainer {
  const service = opts.service ?? 'ghost-a';
  return {
    Name: `/${name}`,
    Config: {
      Image: 'ghost-platform:test',
      User: 'node',
      Env: [`BRANCHLEFT_DEMO_SLUG=${opts.slug ?? 'demo-1'}`, `url=https://${opts.host ?? HOST}`],
      Labels: {
        'com.docker.compose.service': service,
        'com.docker.compose.project': opts.project ?? opts.slug ?? 'demo-1',
      },
    },
    Mounts: [{ Name: opts.volume ?? `${name}-content`, Destination: '/var/lib/ghost/content' }],
    NetworkSettings: {
      Ports: {
        '2368/tcp':
          opts.port === undefined || opts.port === null ? null : [{ HostPort: String(opts.port) }],
      },
    },
  };
}

describe('an approved export is encrypted only to the approval, and routed to the container', () => {
  it('refuses an age recipient that is not the approved one', () => {
    expect(() =>
      parseArgs([...base.map((v) => (v === RECIPIENT ? OTHER : v)), ...approval])
    ).toThrow('the approved recipient');
  });

  it('refuses a promotion recipient that is not the approved one', () => {
    expect(() => parseArgs([...base, '--promotion-recipient', OTHER, ...approval])).toThrow(
      'the approved recipient'
    );
  });

  it('refuses an approved export under a grant other than consented', () => {
    const incident = base.map((v) => (v === 'consented' ? 'incident' : v));
    expect(() => parseArgs([...incident, ...approval])).toThrow('a consented grant');
  });

  it('refuses an approved export with no live colour, or a colour other than a or b', () => {
    const noColour = approval.slice(0, -4);
    expect(() => parseArgs([...base, ...noColour])).toThrow('--live-colour a or b');
    const badColour = approval.map((v) => (v === 'a' ? 'c' : v));
    expect(() => parseArgs([...base, ...badColour])).toThrow('--live-colour a or b');
  });

  it('reads an approved export whose recipient is the approved one', () => {
    const opts = parseArgs([...base, '--promotion-recipient', RECIPIENT, ...approval]);
    expect(opts.approval?.recipientKey).toBe(RECIPIENT);
    expect(opts.ageRecipient).toBe(RECIPIENT);
    expect(opts.liveColour).toBe('a');
  });
});

describe('the container is the one that publishes the live port, as its ghost-<colour> service', () => {
  it('picks the running container of the approved slug that publishes the record port', () => {
    const picked = pickDemoContainer(
      [
        inspected('demo-1-blue', { port: 4002, service: 'ghost-a' }),
        inspected('demo-2-blue', { slug: 'demo-2', port: 4006, service: 'ghost-b' }),
      ],
      PICK,
      { port: 4002, colour: 'a', hostname: HOST }
    );
    expect(picked).toMatchObject({
      name: 'demo-1-blue',
      user: 'node',
      volume: 'demo-1-blue-content',
    });
  });

  it("refuses a previous customer's container in the same slot on the same port", () => {
    // Same slug, project and port as the current customer; only the public address differs.
    const previous = inspected('demo-1-previous', {
      port: 4002,
      service: 'ghost-a',
      host: PREVIOUS_HOST,
    });
    expect(() =>
      pickDemoContainer([previous], PICK, { port: 4002, colour: 'a', hostname: HOST })
    ).toThrow('no-demo-container');
  });

<<<<<<< HEAD
=======
  it('refuses a running demo container that has no content volume', () => {
    const bare = { ...inspected('demo-1-a', { port: 4002, service: 'ghost-a' }), Mounts: [] };
    expect(() =>
      pickDemoContainer([bare], PICK, { port: 4002, colour: 'a', hostname: HOST })
    ).toThrow('no-content-volume');
  });

  it('skips a container whose own address is missing or is not a URL', () => {
    const base = inspected('demo-1-a', { port: 4002, service: 'ghost-a' });
    const noUrl = { ...base, Config: { ...base.Config, Env: ['BRANCHLEFT_DEMO_SLUG=demo-1'] } };
    const badUrl = {
      ...base,
      Config: { ...base.Config, Env: ['BRANCHLEFT_DEMO_SLUG=demo-1', 'url=not a url'] },
    };
    for (const c of [noUrl, badUrl]) {
      expect(() =>
        pickDemoContainer([c], PICK, { port: 4002, colour: 'a', hostname: HOST })
      ).toThrow('no-demo-container');
    }
  });

  it('skips a container with no compose project label, and one with no labels at all', () => {
    const base = inspected('demo-1-a', { port: 4002, service: 'ghost-a' });
    const noProject = {
      ...base,
      Config: { ...base.Config, Labels: { 'com.docker.compose.service': 'ghost-a' } },
    };
    const noLabels = { ...base, Config: { ...base.Config, Labels: undefined } };
    for (const c of [noProject, noLabels]) {
      expect(() =>
        pickDemoContainer([c], PICK, { port: 4002, colour: 'a', hostname: HOST })
      ).toThrow('no-demo-container');
    }
  });

>>>>>>> origin/main
  it('reads the live colour when the slot has two colours running', () => {
    const picked = pickDemoContainer(
      [
        inspected('demo-1-a', { port: 4002, service: 'ghost-a', volume: 'demo-1-content' }),
        inspected('demo-1-b', { port: 4004, service: 'ghost-b', volume: 'demo-1-content' }),
      ],
      PICK,
      { port: 4004, colour: 'b', hostname: HOST }
    );
    expect(picked.name).toBe('demo-1-b');
  });

  it('refuses when no running container publishes the record port', () => {
    expect(() =>
      pickDemoContainer([inspected('demo-1-a', { port: 4002 })], PICK, {
        port: 4999,
        colour: 'a',
        hostname: HOST,
      })
    ).toThrow('no-demo-container');
  });

  it('refuses when two running containers publish the record port', () => {
    expect(() =>
      pickDemoContainer(
        [
          inspected('demo-1-x', { port: 4002, service: 'ghost-a' }),
          inspected('demo-1-y', { port: 4002, service: 'ghost-a' }),
        ],
        PICK,
        { port: 4002, colour: 'a', hostname: HOST }
      )
    ).toThrow('ambiguous-demo-container');
  });

  it('refuses when the port matches a container whose service is not the colour', () => {
    expect(() =>
      pickDemoContainer([inspected('demo-1-a', { port: 4002, service: 'ghost-b' })], PICK, {
        port: 4002,
        colour: 'a',
        hostname: HOST,
      })
    ).toThrow('service-not-colour');
  });

  it('does not take a container of another compose project on the live port', () => {
    expect(() =>
      pickDemoContainer([inspected('other-a', { port: 4002, project: 'demo-9' })], PICK, {
        port: 4002,
        colour: 'a',
        hostname: HOST,
      })
    ).toThrow('no-demo-container');
  });

  it("refuses a slot whose container is another customer's slug, even on the same port", () => {
    expect(() =>
      pickDemoContainer([inspected('demo-9-a', { slug: 'demo-9', port: 4002 })], PICK, {
        port: 4002,
        colour: 'a',
        hostname: HOST,
      })
    ).toThrow('no-demo-container');
  });
});
