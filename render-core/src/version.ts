/**
 * The Ghost version a descriptor *intends*, read from `descriptor.image`
 * rather than stored a second time. This module knows nothing about probing
 * a running instance for its reported version. See version.md.
 */

import type { TenantDescriptor } from './descriptor.js';

// See version.md#reading-the-tag.
const TAG_PATTERN = /^[^@]+:([\w.-]+)@sha256:[0-9a-f]{64}$/;

const SEMVER_PREFIX = /^\d+\.\d+\.\d+/;

/** `null` means unknown, never a mismatch. See version.md#when-the-answer-is-null. */
export function intendedGhostVersion(descriptor: TenantDescriptor): string | null {
  const tagMatch = TAG_PATTERN.exec(descriptor.image);
  if (!tagMatch) return null;
  const semverMatch = SEMVER_PREFIX.exec(tagMatch[1]);
  return semverMatch ? semverMatch[0] : null;
}
