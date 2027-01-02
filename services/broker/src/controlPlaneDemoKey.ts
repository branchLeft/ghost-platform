/**
 * The lifecycle worker's key step: each running demo made before the
 * break-glass switch was turned on gets the key its owner's sign-in link is
 * checked with. Nothing else about the demo changes: its data, its address,
 * its term and its passphrase stay. See controlPlaneDemoKey.md.
 */
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { DemoKeyBroker } from './controlPlaneDemoBroker.js';
import { buildDemoDescriptor, type DemoEstate } from './controlPlaneDemoDescriptor.js';
import type { LifecycleStore } from './controlPlaneDemoProvision.js';

/** The states in which a demo's site is up for its owner. */
const RUNNING_STATES: ReadonlySet<string> = new Set(['LIVE', 'EXTENDED']);

/**
 * Fills the descriptor's passphrase field while it is built, which `validate`
 * requires. It is never sent: `giveKey` empties the field. It is no
 * passphrase's hash: its digest is all zero bytes.
 */
export const IGNORED_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$' + 'A'.repeat(22) + '$' + 'A'.repeat(43);

export interface KeyStepStore extends Pick<
  LifecycleStore,
  'currentState' | 'request' | 'hostname'
> {
  /** Every demo that holds a slot, with its slot. */
  boundDemos(): Promise<readonly { readonly demoId: string; readonly slot: number }[]>;
}

export interface KeyStepDeps {
  readonly store: KeyStepStore;
  readonly broker: DemoKeyBroker;
  readonly estate: DemoEstate;
  readonly trustedPictures?: ((address: string) => boolean) | undefined;
  /** Reason codes and slot numbers only. */
  readonly log: (line: string) => void;
}

/**
 * Sends the key to every running demo. The broker answers at once for a demo
 * that has it. One demo's failure is logged and never stops the next: the demo
 * is left running as it was, and the next pass asks again. Does nothing while
 * the worker names no key.
 */
export async function giveRunningDemosTheKey(deps: KeyStepDeps): Promise<void> {
  const { store, broker, estate, log } = deps;
  if (estate.breakGlassPublicKey === undefined) return;
  for (const { demoId, slot: slotNumber } of await store.boundDemos()) {
    const slot = String(slotNumber) as SlotName;
    try {
      const state = await store.currentState(demoId);
      if (state === undefined || !RUNNING_STATES.has(state.toState)) continue;
      const request = await store.request(demoId);
      const label = await store.hostname(demoId);
      if (request === undefined || label === null || state.leaseEndsAt === null) {
        log(`key slot ${slot}: record incomplete, left alone`);
        continue;
      }
      const ownerEmail = request.verifiedAddress;
      const descriptor = buildDemoDescriptor(
        {
          slot,
          label,
          ownerEmail,
          expiresAt: state.leaseEndsAt,
          argon2idHash: IGNORED_HASH,
          trustedPictures: deps.trustedPictures?.(ownerEmail) === true,
        },
        estate
      );
      const reply = await broker.giveKey(slot, descriptor, demoId);
      if (reply === 'given') await broker.stopOldColour(slot);
      else log(`key slot ${slot}: not given (${reply})`);
    } catch (error) {
      log(`key slot ${slot}: threw (${error instanceof Error ? error.name : 'non-error'})`);
    }
  }
}
