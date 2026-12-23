import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type {
  DemoBroker,
  FreezeAnswer,
  FreezeReceipt,
  FreezeReply,
  ReconcileReply,
  ResetReply,
  SlotReading,
} from '../../src/controlPlaneDemoBroker.js';

/** A receipt of the right shape with placeholder values: structure only, no real digest. */
export const SCRIPTED_RECEIPT: FreezeReceipt = { entry: '0-1', sha256: '0'.repeat(64) };

/** A host that answers as scripted: each list is consumed in order, then its last entry repeats. */
export function scripted(
  replies: {
    reconcile?: (ReconcileReply | { readonly kind: 'running'; readonly colour: 'a' | 'b' })[];
    status?: (SlotReading | undefined)[];
    reset?: ResetReply[];
    freeze?: FreezeReply[];
  } = {}
): DemoBroker & { sent: number; resets: number; freezes: number; order: string[] } {
  const reconcile = [
    ...(replies.reconcile ?? [{ kind: 'running' as const, colour: 'a' as const }]),
  ];
  const status = [...(replies.status ?? [{ phase: 'running', healthy: true }])];
  const reset = [...(replies.reset ?? ['free'])];
  const freeze = [...(replies.freeze ?? ['detached'])];
  const broker = {
    sent: 0,
    resets: 0,
    freezes: 0,
    /** `freeze` and `reset` in the order they were sent. */
    order: [] as string[],
    async reconcile(slot: SlotName) {
      broker.sent += 1;
      const reply = reconcile.length > 1 ? reconcile.shift()! : reconcile[0]!;
      // A running reply echoes the slot the host was sent, as the real broker does.
      if (reply.kind === 'running' && !('slot' in reply)) {
        return { ...reply, slot } as ReconcileReply;
      }
      return reply as ReconcileReply;
    },
    async status() {
      return status.length > 1 ? status.shift() : status[0];
    },
    async reset() {
      broker.resets += 1;
      broker.order.push('reset');
      return reset.length > 1 ? reset.shift()! : reset[0]!;
    },
    async freeze(): Promise<FreezeAnswer> {
      broker.freezes += 1;
      broker.order.push('freeze');
      const reply = freeze.length > 1 ? freeze.shift()! : freeze[0]!;
      return reply === 'detached' ? { reply, receipt: SCRIPTED_RECEIPT } : { reply };
    },
    async demoDrain() {
      return 'drained' as const;
    },
    async demoUndrain() {
      return 'released' as const;
    },
  };
  return broker;
}
