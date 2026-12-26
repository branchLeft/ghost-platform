/** The verified address has no demo request, so there is no demo to end. */
export class NoDemoToEndError extends Error {
  constructor() {
    super('no demo request is recorded for this verified address');
    this.name = 'NoDemoToEndError';
  }
}

/** The demo has an upgrade hold open: the owner's upgrade may still be approved, so it is not ended. */
export class DemoEndHeldError extends Error {
  constructor() {
    super('the demo is held for an upgrade request and cannot be ended now');
    this.name = 'DemoEndHeldError';
  }
}

/** Whether the database refused an end request because a hold is open, found in the error or its causes. */
export function isHeldRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && message.includes('upgrade-hold-open')) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
