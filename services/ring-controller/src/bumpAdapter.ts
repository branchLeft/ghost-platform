import type { BumpDependencies } from './bumpStateMachine.js';
import { colourSwitchDependencies, type ColourHost, type SwitchPlan } from './colourSwitch.js';
import { withDrainRevert, type DrainFlag } from './drainRevert.js';
import { createVerifiedBackup, type TakeTenantDump } from './verifiedBackup.js';

/**
 * The ports a tenant's bump is given from outside. `host` and `page` are the
 * caller's to supply; the rest are the ports the two parts of the bump adapter
 * are written against.
 */
export interface BumpAdapterPorts {
  /** The colour host for this tenant (the real one is not built on main). */
  host: ColourHost;
  /** The one page signal. */
  page: BumpDependencies['page'];
  /** Takes the on-demand dump of exactly one tenant (the backup worker's dump, not built on main). */
  takeDump: TakeTenantDump;
  /** The tenant's drain flag (not built on main). */
  drain: DrainFlag;
  /** The health check run after a switch. */
  verify: BumpDependencies['verify'];
  /** The probe recovery uses after a crash mid-apply. */
  awaitApplySettled: BumpDependencies['awaitApplySettled'];
  /** Optional durable record of each step. */
  persist?: BumpDependencies['persist'];
}

/**
 * Builds one tenant's complete `BumpDependencies` from its ports:
 *
 * - `backup` is the verified on-demand dump. No verified backup of this
 *   tenant means the state machine stops at `backup-failed` and `apply` is
 *   never called, so no switch starts.
 * - `apply` and `revertTraffic` are the colour switch, with the drain flag
 *   put back whenever a switch fails and a failure to put it back being
 *   `failed-unsafe`.
 * - `stopColour` is the colour switch's own teardown.
 */
export function composeBumpDependencies(
  tenantId: string,
  plan: SwitchPlan,
  ports: BumpAdapterPorts
): BumpDependencies {
  const colour = colourSwitchDependencies(ports.host, plan);
  const switching = withDrainRevert(ports.drain, colour);
  return {
    backup: createVerifiedBackup(tenantId, ports.takeDump),
    apply: switching.apply,
    revertTraffic: switching.revertTraffic,
    stopColour: colour.stopColour,
    verify: ports.verify,
    awaitApplySettled: ports.awaitApplySettled,
    page: ports.page,
    ...(ports.persist === undefined ? {} : { persist: ports.persist }),
  };
}
