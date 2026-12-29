/** The one thing the erasure needs of the owner's database layer. */
export interface TrialEraser {
  eraseEndedTrials(): Promise<{ readonly erased: number; readonly heldBack: number }>;
}

/**
 * One run of the 30-day rule for trials that ended (`portal.erase_ended_trials`), so a visitor's
 * record goes with no one clicking anything. Which records go, and when, is the database
 * function's alone: nothing here can shorten the term. The log carries counts, or the name of
 * an error, because its message can carry the database's text. It never throws: the next run
 * tries again.
 */
export async function eraseEndedTrials(
  db: TrialEraser,
  log: (line: string) => void
): Promise<void> {
  try {
    const { erased, heldBack } = await db.eraseEndedTrials();
    if (erased > 0 || heldBack > 0) {
      log(`TrialErasure erased ${String(erased)}, held back ${String(heldBack)}`);
    }
  } catch (error) {
    log(`TrialErasure ${error instanceof Error ? error.name : 'Error'}`);
  }
}
