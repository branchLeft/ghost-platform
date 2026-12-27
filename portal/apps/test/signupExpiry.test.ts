import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalReconciler, ReconcileOutcome } from '../src/console/approvalReconcile.js';
import * as expiryModule from '../src/console/signupExpiry.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The console frees abandoned sign-ups on a timer, with no one clicking anything. What this side
// owes the database function is held in signupLapse.test.ts against a real database; these are the
// parts that need no database: one tick at a time, counts in the log and never a name, an error
// that reaches the caller, and a timer that is really started and shares the console's lock.

type Expiry = typeof expiryModule;
const JOIN = 'running ??= tick().finally(() => {';
const CLEAN: ReconcileOutcome = { seen: 0, recorded: 0, failed: 0, missing: 0, tenants: [] };

function reconciler(
  outcome: ReconcileOutcome = CLEAN
): ApprovalReconciler & { fresh_calls: number } {
  const state = {
    fresh_calls: 0,
    run: () => Promise.resolve(outcome),
    fresh: () => {
      state.fresh_calls += 1;
      return Promise.resolve(outcome);
    },
  };
  return state;
}

function database(result: { freed: number; heldBack: number }): {
  calls: number;
  asked: (readonly string[])[];
  expireSignups(approved: readonly string[]): Promise<{ freed: number; heldBack: number }>;
} {
  const state = {
    calls: 0,
    asked: [] as (readonly string[])[],
    async expireSignups(approved: readonly string[]) {
      state.calls += 1;
      state.asked.push(approved);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return result;
    },
  };
  return state;
}

afterEach(() => clearMutants());

describe('the console expiry', () => {
  it('reads the API fresh, then asks the database once, and logs counts only', async () => {
    const db = database({ freed: 3, heldBack: 1 });
    const read = reconciler();
    const lines: string[] = [];
    const outcome = await createSignupExpiry(db, read, createSignupLock(), (line) =>
      lines.push(line)
    ).run();
    expect(outcome).toEqual({ freed: 3, heldBack: 1 });
    expect(db.calls).toBe(1);
    expect(read.fresh_calls).toBe(1);
    expect(lines).toEqual(['SignupExpiry freed 3, held back 1']);
  });

  it('says nothing when there was nothing to do', async () => {
    const lines: string[] = [];
    await createSignupExpiry(
      database({ freed: 0, heldBack: 0 }),
      reconciler(),
      createSignupLock(),
      (line) => lines.push(line)
    ).run();
    expect(lines).toEqual([]);
  });

  it('hands the database every tenant the API names, and a waiting approval does not stop the tick', async () => {
    const db = database({ freed: 1, heldBack: 0 });
    const named = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const outcome = await createSignupExpiry(
      db,
      reconciler({ ...CLEAN, seen: 2, waiting: { 'not-paid': 2 }, tenants: named }),
      createSignupLock(),
      () => undefined
    ).run();
    expect(outcome).toEqual({ freed: 1, heldBack: 0 });
    expect(db.asked).toEqual([named]);
  });

  it('goes on when an approval is left unwritten, hands its tenant over as any other, and says so', async () => {
    const db = database({ freed: 1, heldBack: 0 });
    const named = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const lines: string[] = [];
    const outcome = await createSignupExpiry(
      db,
      reconciler({ ...CLEAN, seen: 2, failed: 2, tenants: named }),
      createSignupLock(),
      (line) => lines.push(line)
    ).run();
    expect(outcome).toEqual({ freed: 1, heldBack: 0 });
    expect(db.asked).toEqual([named]);
    expect(lines).toEqual([
      'SignupExpiry kept the customers of 2 unwritten approval(s)',
      'SignupExpiry freed 1, held back 0',
    ]);
  });

  it('asks the database nothing when the API cannot be read', async () => {
    const db = database({ freed: 1, heldBack: 0 });
    const lines: string[] = [];
    const outcome = await createSignupExpiry(
      db,
      {
        run: () => Promise.reject(new Error('down')),
        fresh: () => Promise.reject(new Error('down')),
      },
      createSignupLock(),
      (line) => lines.push(line)
    ).run();
    expect(outcome).toEqual({ freed: 0, heldBack: 0, skipped: 'approvals-unreadable' });
    expect(db.calls).toBe(0);
    expect(lines).toEqual(['SignupExpiry skipped: the approvals could not be read']);
  });

  it('joins a tick already running instead of starting a second', async () => {
    const db = database({ freed: 0, heldBack: 0 });
    const expiry = createSignupExpiry(db, reconciler(), createSignupLock(), () => undefined);
    await Promise.all([expiry.run(), expiry.run(), expiry.run()]);
    expect(db.calls).toBe(1);
    await expiry.run();
    expect(db.calls).toBe(2);
  });

  it('lets a database error reach the caller, and tries again at the next tick', async () => {
    let fail = true;
    const expiry = createSignupExpiry(
      {
        async expireSignups() {
          if (fail) throw new Error('connection lost');
          return { freed: 0, heldBack: 0 };
        },
      },
      reconciler(),
      createSignupLock(),
      () => undefined
    );
    await expect(expiry.run()).rejects.toThrow('connection lost');
    fail = false;
    await expect(expiry.run()).resolves.toEqual({ freed: 0, heldBack: 0 });
  });

  it('is started by the console on a timer, only where the API is read, and shares the console’s lock', () => {
    const main = readFileSync(new URL('../src/console/main.ts', import.meta.url), 'utf8');
    expect(main).toContain('createSignupExpiry(db, reconciler, signupLock, writeLine)');
    expect(main).toMatch(/setInterval\(expireSignups, SIGNUP_EXPIRY_INTERVAL_MS\)\.unref\(\)/);
    expect(main).toMatch(/SIGNUP_EXPIRY_INTERVAL_MS = 15 \* 60_000/);
    expect(main).toMatch(/\n\s+expireSignups\(\);\n/);
    expect(main).toMatch(/createOwnerConsole\(\{[^}]*signupLock,/s);
    // It sits inside the block that exists only when the approval API is configured.
    expect(main.indexOf('if (config.provisioning !== undefined) {')).toBeLessThan(
      main.indexOf('createSignupExpiry(db, reconciler')
    );
  });
});

describe('sabotage: the console expiry', () => {
  it('with the join cut out, two ticks at once read and ask twice: the join test would be red', async () => {
    const mutant = await importSabotaged<Expiry>(
      'signup-expiry-no-join',
      JOIN,
      'running = tick().finally(() => {',
      'console/signupExpiry.ts'
    );
    const db = database({ freed: 0, heldBack: 0 });
    const expiry = mutant.createSignupExpiry(db, reconciler(), createSignupLock(), () => undefined);
    await Promise.all([expiry.run(), expiry.run()]);
    expect(db.calls).toBe(2);
  });

  it('refuses a mutation whose target is not in the module', async () => {
    await expect(
      importSabotaged<Expiry>(
        'signup-expiry-missing',
        'no such text',
        'x',
        'console/signupExpiry.ts'
      )
    ).rejects.toThrow(/exactly once/);
  });
});
