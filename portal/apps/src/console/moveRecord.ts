/**
 * The console's writer of an approved move. Kept apart from the requests screen so it can be tested
 * without the portal's database package: the screen passes the database in.
 */

/** The owner's writes of a demo's move, as the database offers them. */
export interface MoveWriter {
  demoHostname(demoId: string): Promise<string | null>;
  recordMoveApproval(input: {
    approvalId: string;
    requestId: string;
    tenantId: string;
    demoName: string;
    approvedAt: Date;
    signature: string | null;
  }): Promise<number>;
}

/** The move an approval starts: the request, its demo, the tenant and the approval's time. */
export interface MoveApprovalOf {
  readonly approvalId: string;
  readonly requestId: string;
  readonly tenantId: string;
  readonly demoId: string;
  readonly approvedAt: string;
}

/** Writes an approved move. Resolves only once the row is written; a refusal throws. */
export type RecordMove = (move: MoveApprovalOf) => Promise<void>;

/** Raised when a demo has no label yet, so its move has no name to be written under. */
export class MoveWithoutNameError extends Error {
  constructor() {
    super('move-no-demo-name');
    this.name = 'MoveWithoutNameError';
  }
}

/**
 * The console's move writer. The row's demo name is the demo's label, the same name the lifecycle
 * worker maps a request by. The signature is not passed: the approve answer does not carry it, so
 * the row is written without one, and nothing in this path shows, returns or logs it.
 */
export function moveRecorder(db: MoveWriter): RecordMove {
  return async (move) => {
    const demoName = await db.demoHostname(move.demoId);
    if (demoName === null) throw new MoveWithoutNameError();
    await db.recordMoveApproval({
      approvalId: move.approvalId,
      requestId: move.requestId,
      tenantId: move.tenantId,
      demoName,
      approvedAt: new Date(move.approvedAt),
      signature: null,
    });
  };
}
