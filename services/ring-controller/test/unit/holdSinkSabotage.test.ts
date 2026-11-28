/**
 * Sabotage pairs for the hold sink. Each one breaks a real line of `src/` in a
 * throwaway copy, asserts the property FAILS on that copy, then asserts it
 * HOLDS on the real module. A property that held on both would prove nothing
 * about the line.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as real from '../../src/holdSink.js';
import { HOLD_RECORD_DIR } from '../../src/holdSink.js';
import {
  DETAIL,
  LABELS,
  OTHER_DIGEST,
  TENANT_ID,
  heldFixture,
  makeRig,
  makeTracker,
  type Behaviour,
} from './helpers/fakeTracker.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

type Module = typeof real;

afterAll(() => {
  cleanupSabotageTmp();
});

const sabotaged = (...mutations: Mutation[]) => importSabotaged<Module>('holdSink.ts', mutations);

/** The pair: the property is false on the sabotaged copy and true on the real module. */
async function expectPair(
  mutations: Mutation[],
  scenario: (mod: Module) => Promise<boolean>
): Promise<void> {
  expect(await scenario(await sabotaged(...mutations))).toBe(false);
  expect(await scenario(real)).toBe(true);
}

function rig(mod: Module, behaviour: Behaviour = {}) {
  const made = makeRig();
  const tracker = makeTracker(behaviour, made.publicKeyPem);
  const make = (overrides = {}) =>
    mod.createHoldSink(made.config({ transport: tracker.transport, ...overrides }));
  const recordDir = join(made.stateDir, HOLD_RECORD_DIR);
  return { made, tracker, make, recordDir };
}

/** True when the call rejected, which is what a hold that was not raised must do. */
const rejected = (promise: Promise<unknown>): Promise<boolean> =>
  promise.then(
    () => false,
    () => true
  );

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

describe('sabotage: the record is what makes a hold survive', () => {
  it('a hold lost to a failed network is gone when the record write is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'if (existing === undefined) await writeRecord(fresh);',
          replace: 'if (existing === undefined) void fresh;',
        },
      ],
      async (mod) => {
        const { make, recordDir } = rig(mod, { down: true });
        await make().hold(heldFixture());
        return existsSync(recordDir) && readdirSync(recordDir).length === 1;
      }
    ));

  it('a restart re-files a hold already filed when the filed mark is not honoured', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: '.filter((record) => record.filed === undefined)',
          replace: '.filter(() => true)',
        },
      ],
      async (mod) => {
        const { make, tracker } = rig(mod);
        await make().hold(heldFixture());
        const sent = tracker.requests.length;
        await make().hold(heldFixture());
        return tracker.requests.length === sent;
      }
    ));

  it('an unfiled hold is dropped by settle when the filed check is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'if (record.filed !== undefined) await removeFileIfPresent(recordPath(record.key));',
          replace: 'await removeFileIfPresent(recordPath(record.key));',
        },
      ],
      async (mod) => {
        const { make, recordDir } = rig(mod, { down: true });
        await make().hold(heldFixture());
        await make().settle();
        return readdirSync(recordDir).length === 1;
      }
    ));

  it('an older unfiled hold is dropped by a newer release when the filed check is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'if (record.digest !== fresh.digest && record.filed !== undefined) {',
          replace: 'if (record.digest !== fresh.digest) {',
        },
      ],
      async (mod) => {
        const { make, recordDir } = rig(mod, { down: true });
        await make().hold(heldFixture());
        await make().hold(heldFixture({ digest: OTHER_DIGEST }));
        return readdirSync(recordDir).length === 2;
      }
    ));

  it('a record whose fields do not hash to its name is trusted when the hash check is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'if (holdKey(record) !== key || parsed.key !== key) return undefined;',
          replace: '',
        },
      ],
      async (mod) => {
        const { made, make, recordDir } = rig(mod, { down: true });
        await make().hold(heldFixture());
        const file = join(recordDir, readdirSync(recordDir)[0] as string);
        const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        writeFileSync(file, JSON.stringify({ ...stored, reason: 'gate-red' }));
        await make().settle();
        return !readFileSync(made.gaugeFile, 'utf8').includes('gate-red');
      }
    ));
});

describe('sabotage: a hold nobody received is never reported as raised', () => {
  it.skipIf(process.getuid?.() === 0)(
    'a record that cannot be written resolves when the write error is swallowed',
    () =>
      expectPair(
        [
          {
            file: 'holdSink.ts',
            find: 'await writeFileAtomic(recordPath(record.key), `${JSON.stringify(record)}\\n`);',
            replace:
              'await writeFileAtomic(recordPath(record.key), `${JSON.stringify(record)}\\n`).catch(() => undefined);',
          },
        ],
        async (mod) => {
          const { make, recordDir } = rig(mod);
          mkdirSync(recordDir, { recursive: true });
          chmodSync(recordDir, 0o500);
          try {
            return await rejected(make().hold(heldFixture()));
          } finally {
            chmodSync(recordDir, 0o700);
          }
        }
      )
  );

  it('a gauge that cannot be written resolves when the write error is swallowed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'await writeFileAtomic(config.gaugeFile, renderGauge(records, unreadable), 0o644);',
          replace:
            'await writeFileAtomic(config.gaugeFile, renderGauge(records, unreadable), 0o644).catch(() => undefined);',
        },
      ],
      async (mod) => {
        const { make, made } = rig(mod);
        return rejected(
          make({ gaugeFile: join(made.dir, 'no-such-directory', 'holds.prom') }).hold(heldFixture())
        );
      }
    ));

  it('a hold with an unknown reason is accepted when the reason check is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: "if (!Object.hasOwn(KNOWN_REASONS, held.reason)) throw new Error('the hold has an unknown reason');",
          replace: '',
        },
      ],
      async (mod) => {
        const { make } = rig(mod);
        return rejected(make().hold(heldFixture({ reason: 'made-up' as never })));
      }
    ));

  it('a hold with a malformed digest is accepted when the digest check is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: "if (typeof held.digest !== 'string' || !DIGEST_PATTERN.test(held.digest)) {",
          replace: 'if (false) {',
        },
      ],
      async (mod) => {
        const { make } = rig(mod);
        return rejected(make().hold(heldFixture({ digest: 'sha256:short' })));
      }
    ));
});

describe('sabotage: nothing identifying leaves the host', () => {
  it('the host record keeps unbounded detail when the length cap is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'held.detail.slice(0, MAX_DETAIL_CHARS)',
          replace: 'held.detail',
        },
      ],
      async (mod) => {
        const { make, recordDir } = rig(mod);
        await make().hold(heldFixture({ detail: 'x'.repeat(5000) }));
        const text = readFileSync(join(recordDir, readdirSync(recordDir)[0] as string), 'utf8');
        return text.length < 3000;
      }
    ));

  it('the default transport follows a redirect when redirects are no longer refused', () =>
    expectPair(
      [{ file: 'holdSink.ts', find: "redirect: 'error',", replace: "redirect: 'follow'," }],
      async (mod) => {
        const seen: (FetchInit | undefined)[] = [];
        vi.stubGlobal('fetch', async (_url: string, init?: FetchInit) => {
          seen.push(init);
          return new Response('{}', { status: 200 });
        });
        try {
          await mod.fetchTransport(
            { method: 'GET', url: 'https://api.github.com/x', headers: {} },
            1000
          );
        } finally {
          vi.unstubAllGlobals();
        }
        return seen[0]?.redirect === 'error';
      }
    ));

  it('the detail reaches the filed item when the body is made to carry it', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: '`- Version: ${record.version}`,',
          replace: '`- Version: ${record.version}`, `- Detail: ${record.detail}`,',
        },
      ],
      async (mod) => {
        const { make, tracker } = rig(mod);
        await make().hold(heldFixture());
        return !JSON.stringify(tracker.requests).includes(DETAIL) && tracker.issues.length === 1;
      }
    ));

  it('the tenant id is kept and sent when the opaque reference returns it', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: 'return `tenant-${sha256Hex(tenantId).slice(0, 12)}`;',
          replace: 'return tenantId;',
        },
        {
          file: 'holdSink.ts',
          find: "typeof tenantRef === 'string' && /^tenant-[0-9a-f]{12}$/.test(tenantRef)",
          replace: "typeof tenantRef === 'string'",
        },
      ],
      async (mod) => {
        const { make, tracker, recordDir } = rig(mod);
        await make().hold(heldFixture());
        const kept = readdirSync(recordDir)
          .map((name) => readFileSync(join(recordDir, name), 'utf8'))
          .join('');
        return !kept.includes(TENANT_ID) && !JSON.stringify(tracker.requests).includes(TENANT_ID);
      }
    ));
});

describe('sabotage: no second item, no guess', () => {
  it('a closed item is missed when the search reads open items only', () =>
    expectPair(
      [{ file: 'holdSink.ts', find: '&state=all&', replace: '&state=open&' }],
      async (mod) => {
        const { make, tracker } = rig(mod);
        tracker.seed({
          title: 'closed',
          body: real.holdMarker(real.holdKey(heldFixture())),
          labels: [...LABELS],
          state: 'closed',
        });
        await make().hold(heldFixture());
        return tracker.issues.length === 1;
      }
    ));

  it('an item is created blind when a 200 that is not a list reads as none found', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: "throw new HoldFilingError('the item list was not a list');",
          replace: 'return undefined;',
        },
      ],
      async (mod) => {
        const { make, tracker } = rig(mod, { listBody: { message: 'rate limited' } });
        await make().hold(heldFixture());
        return tracker.issues.length === 0;
      }
    ));

  it('an item filed before its record was marked is filed twice when the marker search is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: '(await findExisting(session, token, marker)) ??',
          replace: '',
        },
      ],
      async (mod) => {
        const { make, tracker } = rig(mod);
        tracker.seed({
          title: 'earlier',
          body: `x\n${real.holdMarker(real.holdKey(heldFixture()))}`,
          labels: [...LABELS],
        });
        await make().hold(heldFixture());
        return tracker.issues.length === 1;
      }
    ));

  it('an item is created blind when too many items to read through counts as none', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: "throw new HoldFilingError('the labelled items could not all be read, so none was created');",
          replace: 'return undefined;',
        },
      ],
      async (mod) => {
        const { make, tracker } = rig(mod);
        for (let index = 0; index < 1000; index += 1) {
          tracker.seed({ title: `o${index}`, body: 'unrelated', labels: [...LABELS] });
        }
        await make().hold(heldFixture());
        return tracker.issues.length === 1000;
      }
    ));

  it('a request leaves after the call budget is spent when the budget check is removed', () =>
    expectPair(
      [{ file: 'holdSink.ts', find: 'if (remaining <= 0) throw', replace: 'if (false) throw' }],
      async (mod) => {
        let clock = 0;
        const { make, tracker } = rig(mod, { onRequest: () => (clock += 30_000) });
        await make({ now: () => clock, filingBudgetMs: 40_000 }).hold(heldFixture());
        return tracker.requests.length === 2;
      }
    ));

  it('a request leaves without a signed app token when the signing is removed', () =>
    expectPair(
      [
        {
          file: 'holdSink.ts',
          find: "jwt = appJwt(config.filing.appId, await readFile(config.filing.keyFile, 'utf8'), now());",
          replace: "jwt = 'unsigned';",
        },
      ],
      async (mod) => {
        const { made, make, tracker } = rig(mod);
        writeFileSync(made.keyFile, 'not a key');
        await make().hold(heldFixture());
        return tracker.requests.length === 0;
      }
    ));
});
