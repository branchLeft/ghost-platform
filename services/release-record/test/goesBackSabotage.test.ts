/**
 * Sabotage for the goesBackTo rule. Each pair breaks one real line of
 * `src/goesBackTo.ts` in a throwaway copy and asserts the copy FILLS the field
 * where it must not (red), then asserts the real module leaves it out (green).
 * A control that held on both would prove nothing about the line.
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as realRule from '../src/goesBackTo.ts';
import { TENANT_DIGEST } from './helpers.ts';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.ts';
import type { Mutation } from './sourceSabotage.ts';

afterAll(() => {
  cleanupSabotageTmp();
});

type RuleModule = Pick<typeof realRule, 'goesBackToFromProof'>;

const OLD = `sha256:${'c'.repeat(64)}`;
const accepted = {
  v: 3,
  outcome: 'accepted',
  ok: true,
  warnings: [],
  old: { ref: `ghost:6.78.0-alpine@${OLD}` },
  new: { ref: `ghost-tenant:6.66.0@${TENANT_DIGEST}` },
};

/** The rule fills the field (true) when given this proof. */
const fills =
  (report: unknown, verifierExit: number | undefined) =>
  (mod: RuleModule): boolean =>
    mod.goesBackToFromProof(report, { tenantDigest: TENANT_DIGEST, verifierExit }).length > 0;

async function pair(mutation: Mutation, fillsWhenRed: (mod: RuleModule) => boolean): Promise<void> {
  expect(fillsWhenRed(await importSabotaged<RuleModule>('goesBackTo.ts', [mutation]))).toBe(true);
  expect(fillsWhenRed(realRule)).toBe(false);
}

describe('goesBackTo: source-mutation sabotage', () => {
  it('a proof the verifier refuses fills nothing once the verifier exit is read', async () => {
    // The report says accepted, but the verifier recomputes and exits 2: a red proof.
    await pair(
      {
        file: 'goesBackTo.ts',
        find: 'if (input.verifierExit !== 0) return [];',
        replace: 'if (false) return [];',
      },
      fills(accepted, 2)
    );
  });

  it('a refused or warned proof fills nothing once the outcome is read', async () => {
    await pair(
      {
        file: 'goesBackTo.ts',
        find: "if (fields['outcome'] !== 'accepted' || fields['ok'] !== true) return [];",
        replace: 'if (false) return [];',
      },
      // No warning listed, so only the outcome line is what refuses it.
      fills({ ...accepted, outcome: 'warned', warnings: [] }, 0)
    );
  });

  it('a proof of another tenant image fills nothing once the tenant digest is compared', async () => {
    await pair(
      {
        file: 'goesBackTo.ts',
        find: 'if (newDigest !== input.tenantDigest) return [];',
        replace: 'if (false) return [];',
      },
      fills({ ...accepted, new: { ref: `ghost:6.85.0-alpine@sha256:${'d'.repeat(64)}` } }, 0)
    );
  });
});
