import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HealthInput, HealthSummary } from '../src/collector/healthCollect.js';
import { parseHealthReport } from '../src/collector/healthReport.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';
import { NOW, ONE, TWO, collect, fakeSink } from './healthText.js';

// The report a tenant host's health checks make: what each colour's health router
// answered, with no version in it. One colour serving is healthy; anything else is unknown.
type State = 'serving' | 'not-serving' | null;
const colours = (tenants: ReadonlyArray<readonly [string, readonly State[]]>): string =>
  JSON.stringify({ tenants: tenants.map(([tenant, states]) => ({ tenant, colours: states })) });

interface CollectModule {
  readonly collectHealth: (input: HealthInput) => Promise<HealthSummary>;
}
interface ReportModule {
  readonly parseHealthReport: typeof parseHealthReport;
}
const brokenCollect = (name: string, target: string, replacement: string): Promise<CollectModule> =>
  importSabotaged<CollectModule>(name, target, replacement, 'collector/healthCollect.ts');
const brokenReport = (name: string, target: string, replacement: string): Promise<ReportModule> =>
  importSabotaged<ReportModule>(name, target, replacement, 'collector/healthReport.ts');

beforeAll(clearMutants);
afterAll(clearMutants);

describe('a report of colour health checks', () => {
  it('records every tenant with the states its colours gave, for the owner layer to decide', async () => {
    const { sink, colourWrites, writes } = fakeSink();
    const { summary, lines } = await collect(
      colours([
        ['placeholder-one', ['serving', 'not-serving']],
        ['placeholder-two', ['not-serving', 'not-serving']],
      ]),
      sink
    );
    expect(writes).toEqual([]);
    expect(colourWrites).toEqual([
      { tenantId: ONE, states: ['serving', 'not-serving'], observedAt: NOW },
      { tenantId: TWO, states: ['not-serving', 'not-serving'], observedAt: NOW },
    ]);
    expect(summary).toEqual({ accepted: true, recorded: 2, unknown: 1, leftOut: 0, failed: 0 });
    expect(lines).toContain('health: placeholder-one: recorded read');
    expect(lines).toContain('health: placeholder-two: recorded unknown: not one colour serving');
  });

  it('writes a tenant with a colour it could not ask, and counts it unknown, never leaving the last reading', async () => {
    const { sink, colourWrites } = fakeSink();
    const { summary } = await collect(colours([['placeholder-one', ['serving', null]]]), sink);
    expect(colourWrites).toEqual([{ tenantId: ONE, states: ['serving', null], observedAt: NOW }]);
    expect(summary).toMatchObject({ recorded: 1, unknown: 1 });
  });

  it('counts two serving colours as unknown, not healthy', async () => {
    const { sink } = fakeSink();
    const { summary } = await collect(colours([['placeholder-one', ['serving', 'serving']]]), sink);
    expect(summary).toMatchObject({ recorded: 1, unknown: 1 });
  });

  it('leaves out an unregistered tenant and counts a refused write as failed, going on with the rest', async () => {
    const { sink, colourWrites } = fakeSink({ failFor: ONE });
    const { summary, lines } = await collect(
      colours([
        ['placeholder-one', ['serving', 'not-serving']],
        ['placeholder-nobody', ['serving', 'not-serving']],
        ['placeholder-two', ['serving', 'not-serving']],
      ]),
      sink
    );
    expect(summary).toEqual({ accepted: true, recorded: 1, unknown: 0, leftOut: 1, failed: 1 });
    expect(colourWrites.map((w) => w.tenantId)).toEqual([TWO]);
    expect(lines).toContain('health: placeholder-one: write failed');
  });

  it('refuses the whole report for a state it does not know, a mixed entry, or an empty colour list', () => {
    const refused = (text: string): boolean => parseHealthReport(text).kind === 'refused';
    expect(refused(colours([['placeholder-one', ['drained' as never, 'serving']]]))).toBe(true);
    expect(
      refused(JSON.stringify({ tenants: [{ tenant: 'placeholder-one', colours: [7] }] }))
    ).toBe(true);
    expect(
      refused(
        JSON.stringify({
          tenants: [{ tenant: 'placeholder-one', colours: ['serving'], scrapes: [] }],
        })
      )
    ).toBe(true);
    expect(refused(colours([['placeholder-one', []]]))).toBe(true);
    expect(refused(colours([['placeholder-one', ['serving', 'serving', 'serving']]]))).toBe(true);
    expect(
      refused(
        colours([
          ['placeholder-one', ['serving']],
          ['placeholder-one', ['serving']],
        ])
      )
    ).toBe(true);
    expect(parseHealthReport(colours([['placeholder-one', ['serving', null]]])).kind).toBe('read');
  });
});

describe('sabotage: a colour check is never read as health it did not show', () => {
  it('RED: a collector that skips the colour entries writes nothing for a tenant, GREEN: the real one records it', async () => {
    const module = await brokenCollect(
      'colours-skipped',
      'if (reported.colours !== undefined) {',
      'if (reported.colours === undefined) {'
    );
    const text = colours([['placeholder-one', ['serving', 'not-serving']]]);
    const red = fakeSink();
    await collect(text, red.sink, module.collectHealth).catch(() => undefined);
    expect(red.colourWrites).toEqual([]);
    const green = fakeSink();
    await collect(text, green.sink);
    expect(green.colourWrites).toHaveLength(1);
  });

  it('RED: a collector that counts a tenant with an unasked colour as read hides it, GREEN: the real one counts it unknown', async () => {
    const module = await brokenCollect(
      'colours-asked',
      'const asked = reported.colours.every((state) => state !== null);',
      'const asked = true;'
    );
    const text = colours([['placeholder-one', ['serving', null]]]);
    const red = await collect(text, fakeSink().sink, module.collectHealth);
    expect(red.summary.unknown).toBe(0);
    const green = await collect(text, fakeSink().sink);
    expect(green.summary.unknown).toBe(1);
  });

  it('RED: a parser that takes any state lets a word it does not know through, GREEN: the real one refuses the report', async () => {
    const module = await brokenReport(
      'colours-any-state',
      '!(COLOUR_STATES as readonly unknown[]).includes(colour)',
      'false'
    );
    const text = JSON.stringify({ tenants: [{ tenant: 'placeholder-one', colours: ['drained'] }] });
    expect(module.parseHealthReport(text).kind).toBe('read');
    expect(parseHealthReport(text).kind).toBe('refused');
  });
});
