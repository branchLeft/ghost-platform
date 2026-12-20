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

function inspected(name: string, slug: string, demoId: string): InspectedContainer {
  return {
    Name: `/${name}`,
    Config: {
      Image: 'ghost-platform:test',
      User: 'node',
      Env: [`BRANCHLEFT_DEMO_SLUG=${slug}`, `BRANCHLEFT_DEMO_ID=${demoId}`],
    },
    Mounts: [{ Name: `${name}-content`, Destination: '/var/lib/ghost/content' }],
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
