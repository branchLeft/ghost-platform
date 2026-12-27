import { readMissing, writeMissing } from './stateFile.js';

/**
 * Which tenants that left something here are gone for good.
 *
 * A tenant with no row in the register may be a customer whose sign-up was deleted. It may
 * also be a live customer in a register that is wrong for a while: restored from an older
 * backup, half re-entered, or the wrong database altogether. One read cannot tell them
 * apart, so a tenant counts as gone only when every whole read over a full day lacked it.
 * One read that holds it again starts the day afresh.
 *
 * The moments are kept in a file of their own beside the state, so a restart does not start
 * the day afresh and an older release, which refuses a state with a field it does not know,
 * still starts. The file holds ids and moments only.
 */
export const GONE_AFTER_MS = 24 * 60 * 60 * 1000;

export class GoneTenants {
  private missing: ReadonlyMap<string, number>;

  constructor(
    private readonly stateDir: string,
    private readonly now: () => Date
  ) {
    this.missing = readMissing(stateDir);
  }

  /**
   * Takes one whole read of the register and the tenants that hold something here, and
   * returns those that are gone. A register that holds nobody says nothing about anybody: it
   * is more likely a fault than a platform with no customer. Throws when the moments cannot
   * be written down, and then nobody is gone.
   */
  after(registered: ReadonlySet<string>, holders: ReadonlySet<string>): Set<string> {
    if (registered.size === 0) return new Set();
    const at = this.now().getTime();
    const missing = new Map<string, number>();
    for (const id of holders) if (!registered.has(id)) missing.set(id, this.missing.get(id) ?? at);
    const same =
      missing.size === this.missing.size && [...missing.keys()].every((id) => this.missing.has(id));
    if (!same) {
      writeMissing(this.stateDir, missing);
      this.missing = missing;
    }
    return new Set(
      [...missing].filter(([, since]) => at - since >= GONE_AFTER_MS).map(([id]) => id)
    );
  }
}
