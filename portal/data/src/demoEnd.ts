/**
 * The prospect's request to end their own demo now. The record is the
 * prospect's say-so and nothing else: the row holds the demo it is about and
 * the database's time. The lifecycle worker looks for it before it moves a
 * term to now, so a demo is never ended on the worker's own say-so, and a
 * request is never deleted or altered, so the end, once asked for, stays asked
 * for.
 */

/** The verified address has no demo request, so there is no demo to end. */
export class NoDemoToEndError extends Error {
  constructor() {
    super('no demo request is recorded for this verified address');
    this.name = 'NoDemoToEndError';
  }
}
