/** The verified address has no demo request, so there is no demo to end. */
export class NoDemoToEndError extends Error {
  constructor() {
    super('no demo request is recorded for this verified address');
    this.name = 'NoDemoToEndError';
  }
}
