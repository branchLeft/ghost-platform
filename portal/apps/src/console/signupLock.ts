/**
 * One thing at a time on the sign-ups: sending an approval, and a tick that writes down every
 * approval the API holds and then frees what lapsed. Without it an approval could be given in the
 * moment between the expiry reading the table and removing a sign-up. The console is the only
 * sender of approvals and runs as one process, so a lock inside it is the whole of the exclusion;
 * the database function's own locks cover a payment, and a sign-up arriving.
 */
export interface SignupLock {
  /** Runs `work` once every earlier piece of work has finished; its error reaches the caller only. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
}

export function createSignupLock(): SignupLock {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    exclusive<T>(work: () => Promise<T>): Promise<T> {
      const result = tail.then(work, work);
      // The next piece waits for this one to end, whether it succeeded or not.
      tail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
  };
}
