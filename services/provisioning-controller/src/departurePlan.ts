import {
  buildFromSpecs,
  noHostnames,
  s3Media,
  slotOf,
  type NotApplicableReason,
  type PlannedStep,
  type StepSpec,
} from './plan.js';
import type { RegisterEntry } from './ports.js';

/**
 * The residual-window marker the last step carries. The window itself (its length and why it has
 * no upper bound) is the portal's one statement of it; this is only the name of what the portal is
 * asked to record, so a change of meaning changes the step's digest.
 */
export const RESIDUAL_WINDOW_RECORD = 'backup-retention';

const mailOff = (e: RegisterEntry): NotApplicableReason | undefined =>
  noHostnames(e) ?? (e.mail === false ? 'mail-off' : undefined);

/**
 * The departure, as specs. Each step undoes one onboarding step on the entry point that did it, and
 * every input is a register value: no step is told what to remove by anything but the tenant's own
 * entry. The `dependsOn` lists are the order's reasons:
 *
 * - the final export comes first, because everything after it is gone for good;
 * - the slot is removed before any credential, database or media is touched, so nothing is using them;
 * - the backup identity goes last of the data steps, because its destruction cannot be undone and
 *   nothing may fail after it that would have needed the data;
 * - the portal organisation is closed only when every other step is recorded done.
 */
const SPECS: readonly StepSpec[] = [
  {
    id: 'take-final-export',
    entryPoint: 'controller',
    scope: 'departure',
    dependsOn: [],
    inputs: (e) => ({ slot: e.appHostSlot, bucket: e.mediaBucket, folder: e.mediaFolder }),
  },
  {
    id: 'withdraw-hostnames',
    entryPoint: 'edge',
    scope: 'departure',
    dependsOn: ['take-final-export'],
    inputs: (e) => ({ hostnames: e.hostnames, port: e.appHostPort, slot: e.appHostSlot }),
    notApplicable: noHostnames,
  },
  {
    id: 'remove-app-host-slot',
    entryPoint: 'app-host',
    scope: 'departure',
    dependsOn: ['take-final-export', 'withdraw-hostnames'],
    inputs: slotOf,
  },
  {
    id: 'withdraw-mail-dns',
    entryPoint: 'dns',
    scope: 'departure',
    dependsOn: ['remove-app-host-slot'],
    inputs: (e) => ({ hostnames: e.hostnames }),
    notApplicable: mailOff,
  },
  {
    id: 'revoke-media-credential',
    entryPoint: 'storage-gateway',
    scope: 'departure',
    dependsOn: ['remove-app-host-slot'],
    inputs: (e) => ({ bucket: e.mediaBucket, prefix: e.mediaFolder }),
    notApplicable: s3Media,
  },
  {
    id: 'revoke-state-credential',
    entryPoint: 'storage-gateway',
    scope: 'departure',
    dependsOn: ['remove-app-host-slot'],
    inputs: (e) => ({ prefix: e.stateFolder }),
    notApplicable: s3Media,
  },
  {
    id: 'erase-media',
    entryPoint: 'storage-gateway',
    scope: 'departure',
    dependsOn: ['revoke-media-credential'],
    inputs: (e) => ({ bucket: e.mediaBucket, folder: e.mediaFolder }),
    notApplicable: s3Media,
  },
  {
    id: 'purge-media-cache',
    entryPoint: 'edge',
    scope: 'departure',
    dependsOn: ['erase-media'],
    inputs: (e) => ({ folder: e.mediaFolder }),
    notApplicable: s3Media,
  },
  {
    id: 'drop-database',
    entryPoint: 'db-host',
    scope: 'departure',
    dependsOn: ['take-final-export', 'remove-app-host-slot'],
    inputs: (e) => ({ slot: e.appHostSlot }),
  },
  {
    id: 'erase-backup-identity',
    entryPoint: 'controller',
    scope: 'departure',
    dependsOn: ['drop-database', 'erase-media', 'purge-media-cache'],
    inputs: (e) => ({ slot: e.appHostSlot, escrowName: `BACKUP_IDENTITY_${e.appHostSlot}` }),
    notApplicable: (e) => (e.backups === false ? 'backups-off' : undefined),
  },
  {
    id: 'close-portal-organisation',
    entryPoint: 'controller',
    scope: 'departure',
    dependsOn: [
      'withdraw-mail-dns',
      'revoke-state-credential',
      'drop-database',
      'erase-backup-identity',
    ],
    inputs: (e) => ({ slot: e.appHostSlot, residualWindow: RESIDUAL_WINDOW_RECORD }),
  },
];

export function buildDepartureSteps(entry: RegisterEntry): PlannedStep[] {
  return buildFromSpecs(entry, SPECS);
}
