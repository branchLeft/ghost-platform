import { DIGEST } from './record.ts';

/**
 * Which image digests a rollback proof lets a release record name in its
 * `goesBackTo` field. Only the proof's own result counts: the report the proof
 * wrote, and the exit code of `rollback-proof/cli.mjs verify` on that report.
 *
 * A digest is named only when all of these hold:
 *   - the verifier exits 0 (its own recomputation of every check accepts the pair),
 *   - the report's outcome is `accepted`: clean, with no warning. A `warned` proof
 *     is a way back that is red, so it leaves the digest out,
 *   - the report was run on this release's tenant image: its `new` digest is the
 *     record's `ghost-tenant` digest, so a proof of some other image proves nothing here,
 *   - the digest named is the old image's, a real sha256 digest and not the release itself.
 *
 * Anything else returns an empty list, which the writer reads as "field absent".
 * Pure: the verifier's exit code is passed in, so the rule is tested without a process.
 */
export function goesBackToFromProof(
  report: unknown,
  input: { readonly tenantDigest: string; readonly verifierExit: number | undefined }
): string[] {
  if (input.verifierExit !== 0) return [];
  if (typeof report !== 'object' || report === null || Array.isArray(report)) return [];
  const fields = report as Record<string, unknown>;
  if (fields['outcome'] !== 'accepted' || fields['ok'] !== true) return [];
  const warnings = fields['warnings'];
  if (warnings !== undefined && !(Array.isArray(warnings) && warnings.length === 0)) return [];
  const newDigest = digestOf(fields['new']);
  const oldDigest = digestOf(fields['old']);
  if (newDigest !== input.tenantDigest) return [];
  if (oldDigest === undefined || oldDigest === input.tenantDigest) return [];
  return [oldDigest];
}

function digestOf(side: unknown): string | undefined {
  if (typeof side !== 'object' || side === null) return undefined;
  const ref = (side as Record<string, unknown>)['ref'];
  if (typeof ref !== 'string') return undefined;
  const at = ref.lastIndexOf('@');
  if (at < 0) return undefined;
  const digest = ref.slice(at + 1);
  return DIGEST.test(digest) ? digest : undefined;
}

/** The refs a report was run with, for the verifier's own `--old` and `--new`. */
export function refsOf(
  report: unknown
): { readonly old: string; readonly new: string } | undefined {
  if (typeof report !== 'object' || report === null) return undefined;
  const fields = report as Record<string, unknown>;
  const oldRef = (fields['old'] as Record<string, unknown> | undefined)?.['ref'];
  const newRef = (fields['new'] as Record<string, unknown> | undefined)?.['ref'];
  return typeof oldRef === 'string' && typeof newRef === 'string'
    ? { old: oldRef, new: newRef }
    : undefined;
}
