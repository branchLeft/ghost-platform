'use strict';

// Ghost wraps a typed @tryghost/errors error as a 415 that tells the
// customer the truth; a plain Error becomes an opaque 500. See
// refusal-error.md#refusal-wording for why the wording then splits by
// classification.
const GENERIC_CONTEXT =
  'This image could not be accepted. It did not pass the platform safety check.';

function specificContext(classification) {
  return `This image could not be accepted. It was flagged by the platform safety check as ${classification}.`;
}

// `GhostErrors` is `@tryghost/errors`, injected rather than required here so
// this module stays testable without it: Ghost's own image already carries
// it (it is Ghost core's own dependency), and the entry file wires the real
// module in only when this class is loaded inside Ghost.
// Who is reading the refusal. The wording is decided by the audience, not by
// the caller's guess about it: anything that is not exactly TENANT_STAFF gets
// the neutral message, so an unknown or missing audience fails closed.
const AUDIENCE = Object.freeze({
  ANONYMOUS: 'anonymous',
  TENANT_STAFF: 'tenant-staff',
});

// A tier-two (csam) match stays generic even for tenant staff: an
// authenticated account can be a compromised one, and the specific reason is
// operational intelligence. Only an ordinary match is named, and only to
// tenant staff.
function buildRefusalError(GhostErrors, verdict, audience) {
  const named = verdict.classification !== 'csam' && audience === AUDIENCE.TENANT_STAFF;
  const context = named ? specificContext(verdict.classification) : GENERIC_CONTEXT;
  return new GhostErrors.UnsupportedMediaTypeError({
    message: 'Unsupported media error, cannot upload image.',
    context,
  });
}

// Not a refusal of the bytes: nothing was looked at. The decorator has no
// verdict source, so it cannot vouch for any upload and declines all of
// them. A 503 says "the service cannot do this right now", which is the
// truth, and it names no classification because none was reached.
const UNCONFIGURED_MESSAGE =
  'Uploads are unavailable: the platform safety check is not configured.';
const UNCONFIGURED_CONTEXT =
  'This site cannot accept uploads until its safety check is set up. Contact support.';

function buildScannerUnconfiguredError(GhostErrors) {
  return new GhostErrors.MaintenanceError({
    message: UNCONFIGURED_MESSAGE,
    context: UNCONFIGURED_CONTEXT,
  });
}

// A tree of files (a theme) cannot be accepted-and-held the way one upload
// can: its files are served from where they land. So a verdict that has not
// arrived yet declines the whole tree, and nothing is kept for it.
const VERDICT_PENDING_MESSAGE =
  'Uploads are unavailable: the platform safety check has not answered yet.';
const VERDICT_PENDING_CONTEXT =
  'This upload could not be checked right now and was not accepted. Try again later.';

function buildVerdictPendingError(GhostErrors) {
  return new GhostErrors.MaintenanceError({
    message: VERDICT_PENDING_MESSAGE,
    context: VERDICT_PENDING_CONTEXT,
  });
}

// An entry the checks cannot read as bytes (a link, a device, a socket), or
// a write that carries no file tree to walk. Declined: unchecked is refused.
const UNCHECKABLE_MESSAGE = 'Unsupported media error, cannot accept this upload.';
const UNCHECKABLE_CONTEXT =
  'This upload contains content that could not be checked by the platform safety check.';

function buildUncheckableError(GhostErrors) {
  return new GhostErrors.UnsupportedMediaTypeError({
    message: UNCHECKABLE_MESSAGE,
    context: UNCHECKABLE_CONTEXT,
  });
}

// Video and audio on a tier that does not accept them. Nothing was hashed or
// checked: no automated check exists for them, so they are declined by what
// they are. The wording is a placeholder the owner replaces.
const VIDEO_AUDIO_REFUSED_MESSAGE = 'VIDEO_AUDIO_REFUSED_MESSAGE_PLACEHOLDER';
const VIDEO_AUDIO_REFUSED_CONTEXT = 'VIDEO_AUDIO_REFUSED_CONTEXT_PLACEHOLDER';

function buildVideoAudioRefusedError(GhostErrors) {
  return new GhostErrors.UnsupportedMediaTypeError({
    message: VIDEO_AUDIO_REFUSED_MESSAGE,
    context: VIDEO_AUDIO_REFUSED_CONTEXT,
  });
}

// A file that is not a picture the image check can decode, on a tier that
// accepts only images. Declined by what it is, before anything is hashed. The
// wording is a placeholder the owner replaces.
const NOT_IMAGE_REFUSED_MESSAGE = 'NOT_IMAGE_REFUSED_MESSAGE_PLACEHOLDER';
const NOT_IMAGE_REFUSED_CONTEXT = 'NOT_IMAGE_REFUSED_CONTEXT_PLACEHOLDER';

function buildNotImageRefusedError(GhostErrors) {
  return new GhostErrors.UnsupportedMediaTypeError({
    message: NOT_IMAGE_REFUSED_MESSAGE,
    context: NOT_IMAGE_REFUSED_CONTEXT,
  });
}

// A file the check cannot judge whole (several pictures in one file, or a
// decoder that throws on it). Declined before anything is stored, so nothing
// is sealed, quarantined or held. It carries the same wording as a file that
// is not a picture.
function buildCannotJudgeRefusedError(GhostErrors) {
  return new GhostErrors.UnsupportedMediaTypeError({
    message: NOT_IMAGE_REFUSED_MESSAGE,
    context: NOT_IMAGE_REFUSED_CONTEXT,
  });
}

// A resized copy of a stored picture that the check cannot judge whole (an
// animation resized by Ghost's size middleware). Ghost's middleware answers
// NoContentError by redirecting the reader to the original, which is served as
// it is, and nothing is stored. Internal: the reader sees the redirect only.
function buildResizeDeclinedError(GhostErrors) {
  return new GhostErrors.NoContentError({
    message: 'A resized copy that cannot be judged whole was not stored; the original is served.',
  });
}

// The upload-name tables (promised names and lapses) are full, or a file's
// promised name lapsed before it was saved. Nothing about the bytes was
// judged, and the import can be run again, so it is a 503 and not a 415.
const NAMES_FULL_MESSAGE =
  'ScanningStorageAdapter: too many upload names are reserved or lapsed and not yet saved; ' +
  'a lapsed name clears only when its file is promised again or this process restarts';
const NAMES_FULL_CONTEXT =
  'Uploads are unavailable until earlier imports finish or this site restarts. Try again later.';

function buildNamesFullError(GhostErrors) {
  return new GhostErrors.MaintenanceError({
    message: NAMES_FULL_MESSAGE,
    context: NAMES_FULL_CONTEXT,
  });
}

const NAME_LAPSED_CONTEXT =
  'The name promised to this file expired before it was saved, so nothing was stored. Run the import again.';

function buildNameLapsedError(GhostErrors, fileName) {
  return new GhostErrors.MaintenanceError({
    message: `ScanningStorageAdapter: the name promised to "${fileName}" lapsed after an hour before it was saved, so nothing was stored under another name; run the import again`,
    context: NAME_LAPSED_CONTEXT,
  });
}

// A picture with bytes after its own end, or one that cannot be walked to its
// end. Declined before anything is stored: those bytes would be served with it.
const PICTURE_REFUSED_MESSAGE = 'Unsupported media error, cannot upload image.';
const PICTURE_REFUSED_CONTEXT =
  'This image could not be accepted. It has data after the end of the picture, or is damaged.';

function buildPictureRefusedError(GhostErrors) {
  return new GhostErrors.UnsupportedMediaTypeError({
    message: PICTURE_REFUSED_MESSAGE,
    context: PICTURE_REFUSED_CONTEXT,
  });
}

// This site already has as many uploads waiting for a verdict as its limit
// allows. Nothing is quarantined; another site is unaffected.
const HOLD_FULL_MESSAGE = 'Uploads are temporarily unavailable on this site.';
const HOLD_FULL_CONTEXT =
  'Too many uploads on this site are waiting for their safety check. Try again later.';

function buildHoldFullError(GhostErrors) {
  return new GhostErrors.MaintenanceError({
    message: HOLD_FULL_MESSAGE,
    context: HOLD_FULL_CONTEXT,
  });
}

module.exports = {
  buildPictureRefusedError,
  buildHoldFullError,
  AUDIENCE,
  buildRefusalError,
  buildNamesFullError,
  buildNameLapsedError,
  buildScannerUnconfiguredError,
  buildVerdictPendingError,
  buildUncheckableError,
  buildVideoAudioRefusedError,
  buildNotImageRefusedError,
  buildCannotJudgeRefusedError,
  buildResizeDeclinedError,
  NOT_IMAGE_REFUSED_MESSAGE,
  NOT_IMAGE_REFUSED_CONTEXT,
  GENERIC_CONTEXT,
  UNCONFIGURED_MESSAGE,
  UNCONFIGURED_CONTEXT,
  VERDICT_PENDING_MESSAGE,
  VERDICT_PENDING_CONTEXT,
  UNCHECKABLE_MESSAGE,
  UNCHECKABLE_CONTEXT,
  VIDEO_AUDIO_REFUSED_MESSAGE,
  VIDEO_AUDIO_REFUSED_CONTEXT,
  specificContext,
};
