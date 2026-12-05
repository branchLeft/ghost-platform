/**
 * Sabotage pairs for the consent hold. Each breaks one real line of `src/hold.ts`
 * in a throwaway copy, asserts the control FAILS on that copy (red), then asserts
 * it HOLDS on the real module (green). A control that held on both would prove
 * nothing about the line.
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as realHold from '../src/hold.ts';
import { HOLD, HOLD_KEY, newKeyPair, signed, signedHoldBy, tamperPayload } from './helpers.ts';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.ts';
import type { Mutation } from './sourceSabotage.ts';

afterAll(() => {
  cleanupSabotageTmp();
});

type HoldModule = Pick<
  typeof realHold,
  'readConsentHold' | 'checkHold' | 'holdObjectKey' | 'HOLD_PREFIX'
>;

const keys = newKeyPair();
const trustedKeys = [keys.publicKey];

const holdWith = (...mutations: Mutation[]) => importSabotaged<HoldModule>('hold.ts', mutations);

/** Red on the sabotaged copy, green on the real module. */
async function pair(mutation: Mutation, controlHolds: (mod: HoldModule) => boolean): Promise<void> {
  expect(controlHolds(await holdWith(mutation))).toBe(false);
  expect(controlHolds(realHold)).toBe(true);
}

/** True only for a clean refusal with the named reason: accepting, throwing or another reason is not it. */
const refusesWith =
  (text: string, reason: string, objectKey?: string) =>
  (mod: HoldModule): boolean => {
    try {
      const result = mod.readConsentHold(text, {
        trustedKeys,
        ...(objectKey === undefined ? {} : { objectKey }),
      });
      return !result.ok && result.reason === reason;
    } catch {
      return false;
    }
  };

describe('the consent hold: source-mutation sabotage', () => {
  it('a hold lands beside the releases only if the holds folder is dropped', async () => {
    // The ring controller lists the release folder; a hold stored flat in it is one
    // listing away from being read as a release.
    await pair(
      { file: 'hold.ts', find: '`${RECORD_PREFIX}consent/`', replace: 'RECORD_PREFIX' },
      (mod) =>
        mod.HOLD_PREFIX === 'release-records/v1/consent/' && mod.holdObjectKey(HOLD) === HOLD_KEY
    );
  });

  it('a tampered hold is refused only because the signature is checked', async () => {
    const tampered = tamperPayload(signedHoldBy(keys), (p) => p.replace('v6.65.0', 'v6.64.0'));
    await pair(
      {
        file: 'hold.ts',
        find: 'if (!verify(null, signedBytes(payload), trusted, signature)) {',
        replace: 'if (false) {',
      },
      refusesWith(tampered, 'bad-signature')
    );
  });

  it('a release record is refused as a hold at the format, and not only further down', async () => {
    // Without the format check the release's own signature still fails (its label is
    // not the hold's), so the reason moves from unknown-format to bad-signature.
    await pair(
      {
        file: 'hold.ts',
        find: 'if (format !== HOLD_FORMAT) return',
        replace: 'if (false) return',
      },
      refusesWith(signed(keys), 'unknown-format')
    );
  });

  it('a hold stored under another hold’s name is refused only because the name is checked', async () => {
    const elsewhere = `release-records/v1/consent/v6.66.0-${'f'.repeat(64)}.json`;
    await pair(
      {
        file: 'hold.ts',
        find: 'if (options.objectKey !== undefined && options.objectKey !== holdObjectKey(checked.value)) {',
        replace: 'if (false) {',
      },
      refusesWith(signedHoldBy(keys), 'wrong-name', elsewhere)
    );
  });

  it('a hold with a field this version does not know is refused only because the fields are fixed', async () => {
    await pair(
      {
        file: 'hold.ts',
        find: 'if (keys.length !== HOLD_KEYS.length || keys.some((key, i) => key !== HOLD_KEYS[i])) {',
        replace: 'if (false) {',
      },
      (mod) => !mod.checkHold({ ...HOLD, extra: 1 }).ok
    );
  });

  it('a hold with no from-version is refused only because it is required', async () => {
    await pair(
      {
        file: 'hold.ts',
        find: "if (typeof from !== 'string' || !VERSION.test(from)) {",
        replace: 'if (false) {',
      },
      (mod) => !mod.checkHold({ ...HOLD, fromVersion: 'latest' }).ok
    );
  });
});
