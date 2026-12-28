/**
 * A picture test may skip where its decoder or its environment is missing (a laptop without the
 * native decoder). In CI (CI=true) a skip is a failure: the missing piece must be there, or the run
 * is red. Call at the top of the test file, with whether the piece is present.
 */
export function requireInCi(present: boolean, what: string): void {
  if (!present && inCi()) {
    throw new Error(`${what} is missing, and CI does not skip picture tests: this run is red`);
  }
}

/** CI is set to 1 or true by the runners; an unset, empty, 0 or false CI is not CI. */
function inCi(): boolean {
  const value = (process.env.CI ?? '').toLowerCase();
  return value !== '' && value !== '0' && value !== 'false';
}
