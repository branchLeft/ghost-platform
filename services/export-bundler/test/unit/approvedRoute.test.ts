import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli.js';
import {
  pickDemoContainer,
  type InspectedContainer,
} from '../../src/containerExport/approvedExport.js';

const RECIPIENT = `age1${'q'.repeat(58)}`;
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
];

function inspected(
  name: string,
  slug: string,
  demoId: string,
  opts: { port?: number; volume?: string } = {}
): InspectedContainer {
  return {
    Name: `/${name}`,
    Config: {
      Image: 'ghost-platform:test',
      User: 'node',
      Env: [`BRANCHLEFT_DEMO_SLUG=${slug}`, `BRANCHLEFT_DEMO_ID=${demoId}`],
    },
    Mounts: [{ Name: opts.volume ?? `${name}-content`, Destination: '/var/lib/ghost/content' }],
    NetworkSettings: {
      Ports: {
        '2368/tcp': opts.port === undefined ? null : [{ HostPort: String(opts.port) }],
      },
    },
  };
}

const PICK = {
  demoSlot: 'demo-1',
  demoId: 'demo-uuid-1',
  promotionId: 'promo-1',
  attemptId: 'a',
  recipientKey: RECIPIENT,
};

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

  it('reads an approved export whose recipient is the approved one', () => {
    const opts = parseArgs([...base, '--promotion-recipient', RECIPIENT, ...approval]);
    expect(opts.approval?.recipientKey).toBe(RECIPIENT);
    expect(opts.ageRecipient).toBe(RECIPIENT);
  });

  it('picks the one running container whose own identity is the approved demo', () => {
    const picked = pickDemoContainer(
      [
        inspected('demo-1-blue', 'demo-1', 'demo-uuid-1'),
        inspected('demo-2-blue', 'demo-2', 'demo-uuid-2'),
      ],
      {
        demoSlot: 'demo-1',
        demoId: 'demo-uuid-1',
        promotionId: 'promo-1',
        attemptId: 'a',
        recipientKey: RECIPIENT,
      }
    );
    expect(picked).toMatchObject({
      name: 'demo-1-blue',
      user: 'node',
      volume: 'demo-1-blue-content',
    });
  });

  it('refuses when no running container has the approved identity', () => {
    expect(() =>
      pickDemoContainer([inspected('demo-2-blue', 'demo-2', 'demo-uuid-2')], {
        demoSlot: 'demo-1',
        demoId: 'demo-uuid-1',
        promotionId: 'promo-1',
        attemptId: 'a',
        recipientKey: RECIPIENT,
      })
    ).toThrow('no-demo-container');
  });

  it("refuses when the approved demo id is not the container's own", () => {
    expect(() =>
      pickDemoContainer([inspected('demo-1-blue', 'demo-1', 'demo-uuid-9')], {
        demoSlot: 'demo-1',
        demoId: 'demo-uuid-1',
        promotionId: 'promo-1',
        attemptId: 'a',
        recipientKey: RECIPIENT,
      })
    ).toThrow('no-demo-container');
  });

  it('refuses when two running containers carry the same identity', () => {
    expect(() =>
      pickDemoContainer(
        [
          inspected('demo-1-blue', 'demo-1', 'demo-uuid-1'),
          inspected('demo-1-green', 'demo-1', 'demo-uuid-1'),
        ],
        {
          demoSlot: 'demo-1',
          demoId: 'demo-uuid-1',
          promotionId: 'promo-1',
          attemptId: 'a',
          recipientKey: RECIPIENT,
        }
      )
    ).toThrow('ambiguous-demo-container');
  });
});

describe("the approved container: a slot's customer, and a slot's two colours", () => {
  it('refuses a slot whose container still carries the previous customer demo id', () => {
    // The slot's uid is shared by every customer of the slot; only the demo's own UUID differs.
    expect(() =>
      pickDemoContainer(
        [inspected('demo-1-blue', 'demo-1', 'previous-customer-uuid', { port: 4002 })],
        { ...PICK, demoId: 'new-customer-uuid' },
        4002
      )
    ).toThrow('no-demo-container');
  });

  it('reads the live colour when two colours of one slot share a content volume', () => {
    const picked = pickDemoContainer(
      [
        inspected('demo-1-blue', 'demo-1', 'demo-uuid-1', { port: 4002, volume: 'demo-1-content' }),
        inspected('demo-1-green', 'demo-1', 'demo-uuid-1', { port: 4004, volume: 'demo-1-content' }),
      ],
      PICK,
      4004
    );
    expect(picked.name).toBe('demo-1-green');
  });

  it('refuses two colours when the slot record names neither of them as live', () => {
    expect(() =>
      pickDemoContainer(
        [
          inspected('demo-1-blue', 'demo-1', 'demo-uuid-1', { port: 4002, volume: 'demo-1-content' }),
          inspected('demo-1-green', 'demo-1', 'demo-uuid-1', { port: 4004, volume: 'demo-1-content' }),
        ],
        PICK,
        4999
      )
    ).toThrow('ambiguous-demo-container');
  });

  it('refuses two containers with the same identity on different volumes, even with a live port', () => {
    expect(() =>
      pickDemoContainer(
        [
          inspected('demo-1-blue', 'demo-1', 'demo-uuid-1', { port: 4002, volume: 'v-one' }),
          inspected('demo-1-green', 'demo-1', 'demo-uuid-1', { port: 4004, volume: 'v-two' }),
        ],
        PICK,
        4004
      )
    ).toThrow('ambiguous-demo-container');
  });
});
