import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DescriptorTargetStore } from '../../src/descriptorTargets.js';
import { createLogger } from '../../src/log.js';
import {
  FALLBACK_EDGES,
  QUOTA_UNKNOWN,
  SWEEGO_ACCOUNT_LIMIT_RULE,
  SweegoAfterMx1Error,
  TargetSubmissionError,
  assertNoSweegoAfterMx1,
  failureKindOf,
  mailClassOf,
  resolveSendingTarget,
  type MailClass,
  type SendingContext,
  type SubmissionFailureKind,
} from '../../src/sendingTarget.js';

const CLASSES: MailClass[] = ['transactional', 'bulk'];
const FAILURES: SubmissionFailureKind[] = ['not-accepted', 'recipient-rejected', 'ambiguous'];

/** A Sweego tenant with Sweego configured and nothing reached: the one context in which Sweego is chosen. */
function healthy(overrides: Partial<SendingContext> = {}): SendingContext {
  return {
    mailClass: 'transactional',
    demo: false,
    sweegoConfigured: true,
    allowanceReached: false,
    accountCapReached: false,
    reachedMx1: false,
    ...overrides,
  };
}

describe('mail class comes from the wire emailId', () => {
  it('is transactional for a null, missing or empty emailId and bulk for any other', () => {
    expect(mailClassOf(null)).toBe('transactional');
    expect(mailClassOf(undefined)).toBe('transactional');
    expect(mailClassOf('')).toBe('transactional');
    expect(mailClassOf('email-1')).toBe('bulk');
  });
});

describe('hard rule: a mx1 route is mx1, always', () => {
  it.each(CLASSES)('is mx1 for %s mail whatever the context', (mailClass) => {
    for (const sweegoConfigured of [true, false]) {
      for (const allowanceReached of [true, false]) {
        for (const accountCapReached of [true, false]) {
          for (const reachedMx1 of [true, false]) {
            for (const demo of [true, false]) {
              expect(
                resolveSendingTarget('mx1', {
                  mailClass,
                  demo,
                  sweegoConfigured,
                  allowanceReached,
                  accountCapReached,
                  reachedMx1,
                })
              ).toBe('mx1');
            }
          }
        }
      }
    }
  });

  it('is mx1 for a route value the type does not name (the conservative reading)', () => {
    expect(resolveSendingTarget('SWEEGO' as never, healthy())).toBe('mx1');
    expect(resolveSendingTarget(undefined as never, healthy())).toBe('mx1');
  });
});

describe('a sweego route is sweego only when every condition for it holds', () => {
  it.each(CLASSES)(
    'sends %s mail to sweego when configured, within allowance and cap',
    (mailClass) => {
      expect(resolveSendingTarget('sweego', healthy({ mailClass }))).toBe('sweego');
    }
  );
});

describe('a Sweego customer waits while Sweego cannot take the mail', () => {
  it.each(CLASSES)('holds %s mail when there is no Sweego delivery client', (mailClass) => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass, sweegoConfigured: false }))).toBe(
      'hold'
    );
  });

  it.each(CLASSES)('holds %s mail while Sweego is suspended', (mailClass) => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass, suspended: true }))).toBe('hold');
  });

  it.each(CLASSES)('holds %s mail once the account cap is reached', (mailClass) => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass, accountCapReached: true }))).toBe(
      'hold'
    );
  });

  it('reads an unknown quota as the cap reached, so it holds and never goes to mx1', () => {
    expect(QUOTA_UNKNOWN.allowanceReached('any')).toBe(true);
    expect(QUOTA_UNKNOWN.accountCapReached()).toBe(true);
    expect(
      resolveSendingTarget('sweego', healthy({ accountCapReached: true, allowanceReached: true }))
    ).toBe('hold');
  });

  it('holds every class when the account cap, suspension and threshold are all set, and never sends to mx1', () => {
    for (const mailClass of CLASSES) {
      for (const newsletterThresholdReached of [true, false]) {
        for (const suspended of [true, false]) {
          expect(
            resolveSendingTarget(
              'sweego',
              healthy({
                mailClass,
                accountCapReached: true,
                newsletterThresholdReached,
                suspended,
              })
            )
          ).toBe('hold');
        }
      }
    }
  });
});

describe('the allowance is only counted: it never routes or holds a message', () => {
  it.each(CLASSES)('sends %s mail to sweego once the tenant allowance is used up', (mailClass) => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass, allowanceReached: true }))).toBe(
      'sweego'
    );
  });

  it('sends a sign-in link and a newsletter of an allowance-latched tenant to sweego alike', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'transactional', allowanceReached: true })
      )
    ).toBe('sweego');
    expect(
      resolveSendingTarget('sweego', healthy({ mailClass: 'bulk', allowanceReached: true }))
    ).toBe('sweego');
  });
});

describe('the account-limit setting: one setting, both kinds wait until the owner answers', () => {
  it('is wait for log-in mail and for newsletters', () => {
    expect(SWEEGO_ACCOUNT_LIMIT_RULE).toEqual({ transactional: 'wait', bulk: 'wait' });
  });

  it.each(CLASSES)('holds %s mail at the cap while its rule is wait', (mailClass) => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass, accountCapReached: true, accountLimitRule: 'wait' })
      )
    ).toBe('hold');
  });

  it('sends a newsletter past the cap only when its own rule says send, and never through mx1', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'bulk', accountCapReached: true, accountLimitRule: 'send' })
      )
    ).toBe('sweego');
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'transactional', accountCapReached: true, accountLimitRule: 'wait' })
      )
    ).toBe('hold');
  });
});

describe('the newsletter threshold holds newsletters only', () => {
  it('holds a newsletter at the threshold', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'bulk', newsletterThresholdReached: true })
      )
    ).toBe('hold');
  });

  it('sends a sign-in link at the threshold to sweego', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'transactional', newsletterThresholdReached: true })
      )
    ).toBe('sweego');
  });

  it('reads an unset threshold or suspension as not reached', () => {
    for (const mailClass of CLASSES) {
      expect(resolveSendingTarget('sweego', healthy({ mailClass }))).toBe('sweego');
    }
  });
});

describe('no failure falls back: a Sweego customer waits, log-in mail included', () => {
  it('has no fallback edge out of sweego, and none out of mx1', () => {
    expect(FALLBACK_EDGES).toEqual({ sweego: [], mx1: [] });
  });

  it('holds a login email after a sweego connection, DNS, auth or 4xx refusal, never mx1', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'transactional', failed: { target: 'sweego', kind: 'not-accepted' } })
      )
    ).toBe('hold');
  });

  it('holds a login email after a recipient rejection (a bad address is bad everywhere)', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({
          mailClass: 'transactional',
          failed: { target: 'sweego', kind: 'recipient-rejected' },
        })
      )
    ).toBe('hold');
  });

  it('holds a login email after an ambiguous failure', () => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'transactional', failed: { target: 'sweego', kind: 'ambiguous' } })
      )
    ).toBe('hold');
  });

  it.each(FAILURES)('holds bulk mail after a %s failure', (kind) => {
    expect(
      resolveSendingTarget(
        'sweego',
        healthy({ mailClass: 'bulk', failed: { target: 'sweego', kind } })
      )
    ).toBe('hold');
  });

  it('is offered to sweego again on the next offer', () => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass: 'bulk' }))).toBe('sweego');
    expect(resolveSendingTarget('sweego', healthy({ mailClass: 'transactional' }))).toBe('sweego');
  });

  it('treats an error that names no kind as ambiguous', () => {
    expect(failureKindOf(new Error('boom'))).toBe('ambiguous');
    expect(failureKindOf('boom')).toBe('ambiguous');
    expect(failureKindOf(new TargetSubmissionError('refused', 'not-accepted'))).toBe(
      'not-accepted'
    );
  });
});

describe('a Sweego customer is never sent to mx1, once an attempt reached it or not', () => {
  it.each(CLASSES)('holds %s mail already pinned to mx1, on a sweego route', (mailClass) => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass, reachedMx1: true }))).toBe('hold');
  });

  it('holds a pinned message even if sweego has since recovered and failed nothing', () => {
    expect(resolveSendingTarget('sweego', healthy({ reachedMx1: true, failed: undefined }))).toBe(
      'hold'
    );
  });

  it('never returns mx1 for a sweego customer, over every class, context, failure and pin', () => {
    let checked = 0;
    for (const mailClass of CLASSES) {
      for (const sweegoConfigured of [true, false]) {
        for (const allowanceReached of [true, false]) {
          for (const accountCapReached of [true, false]) {
            for (const newsletterThresholdReached of [true, false]) {
              for (const suspended of [true, false]) {
                for (const reachedMx1 of [true, false]) {
                  for (const failed of [
                    undefined,
                    ...FAILURES.map((kind) => ({ target: 'sweego' as const, kind })),
                    ...FAILURES.map((kind) => ({ target: 'mx1' as const, kind })),
                  ]) {
                    const decision = resolveSendingTarget(
                      'sweego',
                      healthy({
                        mailClass,
                        sweegoConfigured,
                        allowanceReached,
                        accountCapReached,
                        newsletterThresholdReached,
                        suspended,
                        reachedMx1,
                        failed,
                      })
                    );
                    expect(decision).not.toBe('mx1');
                    checked += 1;
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(2 * 2 * 2 * 2 * 2 * 2 * 2 * 7);
  });
});

describe('hard rule: a demo never goes to sweego', () => {
  it.each(CLASSES)('is mx1 for %s mail from a demo even on a sweego route', (mailClass) => {
    expect(resolveSendingTarget('sweego', healthy({ mailClass, demo: true }))).toBe('mx1');
  });

  it('is never sweego for a demo, over every class and failure', () => {
    for (const mailClass of CLASSES) {
      for (const failed of [
        undefined,
        ...FAILURES.map((kind) => ({ target: 'sweego' as const, kind })),
      ]) {
        expect(resolveSendingTarget('sweego', healthy({ mailClass, demo: true, failed }))).not.toBe(
          'sweego'
        );
      }
    }
  });
});

describe('hard rule: the last guard refuses a decision that would put sweego after mx1', () => {
  it('refuses outright if a decision ever puts sweego after mx1', () => {
    expect(() => assertNoSweegoAfterMx1(true, 'sweego')).toThrow(SweegoAfterMx1Error);
    expect(() => assertNoSweegoAfterMx1(true, 'mx1')).not.toThrow();
    expect(() => assertNoSweegoAfterMx1(true, 'hold')).not.toThrow();
    expect(() => assertNoSweegoAfterMx1(false, 'sweego')).not.toThrow();
  });
});

describe('hard rule: the route configuration cannot express a fallback, exception or per-type key', () => {
  let dir: string;
  const warnings: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'collector-sending-'));
    warnings.length = 0;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['a fallback to sweego beside mx1', { primary: 'mx1', fallback: 'sweego' }],
    ['a login-mail fallback beside mx1', { primary: 'mx1', loginFallback: 'sweego' }],
    ['an exception list', { primary: 'mx1', except: ['transactional'] }],
    ['an allow-list', { primary: 'mx1', allow: ['mx1-to-sweego'] }],
    ['a per-type key', { primary: 'mx1', transactional: 'sweego' }],
    ['a mx1-to-sweego route name', { primary: 'mx1-to-sweego' }],
  ])('makes a route with %s malformed: the host is not drained', async (_label, route) => {
    writeFileSync(
      join(dir, 'tenant-a.json'),
      JSON.stringify({
        kind: 'tenant',
        slug: 'tenant-a',
        appHostIp: '127.0.0.1',
        expiresAt: null,
        mail: { route },
      })
    );
    const store = new DescriptorTargetStore({
      descriptorDir: dir,
      shimScheme: 'http',
      shimPort: 8080,
      maxStalenessMs: 60_000,
      log: createLogger((line) => warnings.push(line)),
    });
    await store.refresh();
    expect(store.targets).toEqual([]);
    expect(warnings.join('\n')).toContain('descriptor_malformed');
  });

  it('marks a demo target as a demo, and a tenant target as no demo', async () => {
    for (const kind of ['demo', 'tenant'] as const) {
      writeFileSync(
        join(dir, `${kind}.json`),
        JSON.stringify({ kind, slug: kind, appHostIp: '127.0.0.1', expiresAt: null })
      );
    }
    const store = new DescriptorTargetStore({
      descriptorDir: dir,
      shimScheme: 'http',
      shimPort: 8080,
      maxStalenessMs: 60_000,
      log: createLogger((line) => warnings.push(line)),
    });
    await store.refresh();
    const byId = Object.fromEntries(store.targets.map((t) => [t.id, t.demo]));
    expect(byId).toEqual({ demo: true, tenant: undefined });
  });
});
