import type { BumpDependencies, StepResult } from './bumpStateMachine.js';

/**
 * The drain flag of one tenant, as the bump sees it: read before a colour
 * switch, and written back when that switch fails. The real port is not built
 * on main; see the PR body for where it would have to come from.
 */
export interface DrainFlag {
  /** Whether the tenant is drained right now. Throwing means the flag cannot be read. */
  read(): Promise<boolean>;
  /** Set the flag. Resolves only once the write is durable. */
  write(drained: boolean): Promise<void>;
}

/** The two colour-switch dependencies this wrapper puts the flag around. */
export type SwitchDependencies = Pick<BumpDependencies, 'apply' | 'revertTraffic'>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wraps a colour switch so that a failed switch puts the drain flag back to the
 * value it had before the bump, so the old copy serves. The flag is left as
 * the switch set it when the switch succeeds.
 *
 * A failure to put the flag back is never success: the revert then reports
 * `ok: false`, which the state machine turns into `failed-unsafe` and pages.
 * The revert still runs in full first, so the traffic flip is never skipped.
 */
export function withDrainRevert(flag: DrainFlag, switching: SwitchDependencies): SwitchDependencies {
  let putBackFailed: string | undefined;

  return {
    apply: async (): Promise<StepResult> => {
      let prior: boolean;
      try {
        prior = await flag.read();
      } catch (error) {
        // Unknown means hold: without the prior value there is no safe put-back,
        // so the switch does not start.
        return {
          ok: false,
          reason: `cannot read the drain flag; switch not started: ${messageOf(error)}`,
        };
      }
      return switchAndPutBack(prior);
    },
    revertTraffic: async (): Promise<StepResult> => {
      const reverted = await switching.revertTraffic();
      if (putBackFailed !== undefined) {
        return { ok: false, reason: `drain flag not put back: ${putBackFailed}` };
      }
      return reverted;
    },
  };

  async function switchAndPutBack(prior: boolean): Promise<StepResult> {
    let result: StepResult;
    try {
      result = await switching.apply();
    } catch (error) {
      result = { ok: false, reason: `switch threw: ${messageOf(error)}` };
    }
    if (result.ok) return result;
    try {
      await flag.write(prior);
    } catch (error) {
      putBackFailed = messageOf(error);
    }
    return result;
  }
}
