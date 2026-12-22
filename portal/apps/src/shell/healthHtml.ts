import { timeElement } from './dates.js';
import { escapeHtml } from './html.js';

/** The reading both portals show; the storage layer's own type satisfies it. */
export interface HealthShown {
  readonly health: string;
  readonly reportedVersion: string | null;
  readonly versionMatch: boolean | null;
  readonly mismatchSince: Date | null;
}

/**
 * The owner's words for a health state. Anything that is not exactly `healthy`
 * or `unhealthy` is unknown, so no unrecognised value reads as healthy. The
 * words are placeholders; the owner supplies the copy.
 */
function healthLabel(health: string): string {
  if (health === 'healthy') return 'HEALTH_WORD_OK';
  if (health === 'unhealthy') return 'HEALTH_WORD_UNHEALTHY';
  return 'HEALTH_WORD_UNKNOWN';
}

/** The values both portals show for one tenant, as already-escaped markup. */
export function renderHealth(health: HealthShown | null): string {
  if (health === null) {
    return '<dl><dt>SITE_HEALTH</dt><dd>NO_READING</dd></dl>';
  }
  const version =
    health.reportedVersion === null ? 'NO_VERSION' : escapeHtml(health.reportedVersion);
  const match =
    health.versionMatch === null
      ? 'MATCH_UNKNOWN'
      : health.versionMatch
        ? 'VERSION_MATCHES'
        : 'VERSION_MISMATCH';
  const since =
    health.mismatchSince === null
      ? ''
      : `<dt>MISMATCH_SINCE</dt><dd>${timeElement(health.mismatchSince)}</dd>`;
  return (
    `<dl><dt>SITE_HEALTH</dt><dd>${healthLabel(health.health)}</dd>` +
    `<dt>GHOST_VERSION</dt><dd>${version}</dd>` +
    `<dt>VERSION_CHECK</dt><dd>${match}</dd>${since}</dl>`
  );
}
