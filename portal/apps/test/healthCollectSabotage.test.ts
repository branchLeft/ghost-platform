import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HealthInput, HealthSummary } from '../src/collector/healthCollect.js';
import { parseHealthReport } from '../src/collector/healthReport.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';
import {
  NOW,
  ONE,
  UNDRAINED_MATCHING,
  UNDRAINED_MISMATCHED,
  collect,
  fakeSink,
  report,
} from './healthText.js';

interface CollectModule {
  readonly collectHealth: (input: HealthInput) => Promise<HealthSummary>;
}
interface ReportModule {
  readonly parseHealthReport: typeof parseHealthReport;
}

const COLLECT = 'collector/healthCollect.ts';
const REPORT = 'collector/healthReport.ts';

const brokenCollect = (name: string, target: string, replacement: string): Promise<CollectModule> =>
  importSabotaged<CollectModule>(name, target, replacement, COLLECT);
const brokenReport = (name: string, target: string, replacement: string): Promise<ReportModule> =>
  importSabotaged<ReportModule>(name, target, replacement, REPORT);

beforeAll(clearMutants);
afterAll(clearMutants);

describe('sabotage: a tenant with an unread colour is never written from the colour that answered', () => {
  it('the helper refuses a mutation that changes nothing', async () => {
    await expect(
      brokenCollect('health-noop', 'text that is not in the module', 'x')
    ).rejects.toThrow('exactly once');
  });

  it('RED: a collector that drops the unread colour and writes the rest shows the tenant healthy, GREEN: the real one writes unknown', async () => {
    const module = await brokenCollect(
      'health-drop-unread',
      'const allRead = texts.length === scrapes.length;',
      'const allRead = true;'
    );
    const text = report([['placeholder-one', [UNDRAINED_MATCHING, null]]]);

    const red = fakeSink();
    await collect(text, red.sink, module.collectHealth);
    expect(red.writes).toEqual([
      { tenantId: ONE, scrapes: [UNDRAINED_MATCHING], observedAt: expect.any(Date) as Date },
    ]);

    const green = fakeSink();
    await collect(text, green.sink);
    expect(green.writes.map((w) => w.scrapes)).toEqual([[]]);
  });

  it('RED: a collector that leaves an unreadable text unwritten keeps the last reading, GREEN: the real one replaces it with unknown', async () => {
    const module = await brokenCollect(
      'health-keep-stale',
      "await input.sink.recordReading(tenantId, [], input.now);\n          outcome = 'unknown: a colour was not readable';",
      "outcome = 'unknown: a colour was not readable';"
    );
    const text = report([['placeholder-one', ['<html>502</html>']]]);

    const red = fakeSink();
    await collect(text, red.sink, module.collectHealth);
    expect(red.writes).toEqual([]);

    const green = fakeSink();
    await collect(text, green.sink);
    expect(green.writes.map((w) => w.scrapes)).toEqual([[]]);
  });

  it('RED: a collector that writes a refused report writes tenants it should not trust, GREEN: the real one writes none', async () => {
    const module = await brokenCollect(
      'health-use-refused',
      "if (parsed.kind === 'refused') {",
      "if (parsed.kind === 'never') {"
    );
    const text = '{"tenants":[],"extra":1}';

    const red = await collect(text, fakeSink().sink, module.collectHealth).catch(
      (error: unknown) => error
    );
    expect(red).toBeInstanceOf(Error);

    const green = await collect(text, fakeSink().sink);
    expect(green.summary.accepted).toBe(false);
  });

  it('RED: a parser that lets a repeated slug through lets the later colour overwrite the earlier, GREEN: the real one refuses', async () => {
    const module = await brokenReport(
      'report-repeat',
      '|| seen.has(slug)) return REFUSED;',
      ') return REFUSED;'
    );
    const text = report([
      ['placeholder-one', [UNDRAINED_MATCHING]],
      ['placeholder-one', [null]],
    ]);
    expect(module.parseHealthReport(text).kind).toBe('read');
    expect(parseHealthReport(text).kind).toBe('refused');
  });
});

describe('sabotage: the counts line says what the readings carry, and nothing else', () => {
  it('RED: a line that counts a mismatch as a match shows the wrong split, GREEN: the real one counts it as a mismatch', async () => {
    const module = await brokenCollect(
      'health-versions-swap',
      'const matchFalse = reported.filter((v) => v.match === false).length;',
      'const matchFalse = reported.filter((v) => v.match === true).length;'
    );
    const text = report([['placeholder-one', [UNDRAINED_MISMATCHED]]]);

    const redLines: string[] = [];
    await module.collectHealth({
      sink: fakeSink().sink,
      report: text,
      now: NOW,
      log: (line) => redLines.push(line),
    });
    expect(redLines).toContain(
      'health: health_versions tenants=1 version_match_true=0 version_match_false=0 unrecognised=0 versions=6.55.0'
    );

    const green = await collect(text, fakeSink().sink);
    expect(green.lines).toContain(
      'health: health_versions tenants=1 version_match_true=0 version_match_false=1 unrecognised=0 versions=6.55.0'
    );
  });
});

describe('sabotage: a label that is not a Ghost version shape is never printed', () => {
  it('RED: a line that prints every reported label shows the slug, GREEN: the real one counts it as unrecognised', async () => {
    const module = await brokenCollect(
      'health-versions-no-shape',
      'const known = reported.filter((v) => GHOST_VERSION.test(v.version as string));',
      'const known = reported;'
    );
    const scrape = UNDRAINED_MATCHING.replace('6.55.0', 'demo-tenant');
    const text = report([['placeholder-one', [scrape]]]);

    const redLines: string[] = [];
    await module.collectHealth({
      sink: fakeSink().sink,
      report: text,
      now: NOW,
      log: (line) => redLines.push(line),
    });
    expect(redLines.join('\n')).toContain('versions=demo-tenant');

    const green = await collect(text, fakeSink().sink);
    expect(green.lines.join('\n')).not.toContain('demo-tenant');
    expect(green.lines).toContain(
      'health: health_versions tenants=0 version_match_true=0 version_match_false=0 unrecognised=1 versions='
    );
  });
});
