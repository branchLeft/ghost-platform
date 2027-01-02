import { chmodSync, renameSync, writeFileSync } from 'node:fs';

/** A demo that holds a slot: its id and the broker slot (0 to 5) it holds. */
export interface HeldDemo {
  readonly demoId: string;
  readonly slot: number;
}

/**
 * The bindings document the promotion controller reads (`readDemoBindings` in
 * services/provisioning-controller/src/promotionStores.ts). The demo host's directory is
 * `demo-<slot>` and its drain slot is the number, as the broker names a slot's directory
 * (services/broker/src/controlPlaneDemoDescriptor.ts). Keys are exactly those the reader accepts.
 *
 * @throws Error when a row is not a demo id or a slot the reader would refuse
 */
export function demoBindingsDocument(rows: readonly HeldDemo[]): string {
  const bindings = rows.map((row) => {
    if (row.demoId === '') throw new Error('a demo id is empty');
    if (!Number.isInteger(row.slot) || row.slot < 0 || row.slot > 5) {
      throw new Error('a demo slot is outside 0 to 5');
    }
    return { demoId: row.demoId, exportSlot: `demo-${row.slot}`, drainSlot: String(row.slot) };
  });
  return `${JSON.stringify({ bindings })}\n`;
}

/**
 * Replaces the bindings file in one step: the document is written beside it and renamed over
 * it, so the reader never sees half a file. The file is readable by all and writable by its
 * owner only, which is what the reader requires.
 */
export function writeDemoBindings(path: string, rows: readonly HeldDemo[]): void {
  const document = demoBindingsDocument(rows);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, document, { mode: 0o644 });
  chmodSync(temporary, 0o644);
  renameSync(temporary, path);
}
