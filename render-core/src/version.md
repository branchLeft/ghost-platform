# version.ts

## Intended version

The Ghost version a descriptor *intends*, read from `descriptor.image`
rather than stored a second time. `image` is pinned by digest
(`brand.ts#validateDigestPinnedRef`); the optional human-readable tag beside
the digest — kept, per that validator's own comment, "for a human reading
the ref" — is the only place a Ghost version appears anywhere in this
schema. This value is needed for one purpose only: comparing it against
what a running Ghost instance reports about itself. That "reported" half
never comes from here — the reported version comes from the instance,
never from our own records — so this module knows nothing about probing
anything live.

## Reading the tag

The tag, when present, is everything between the name's own trailing `:` and
the `@` that starts the digest. `validateDigestPinnedRef`'s pattern already
guarantees the name itself carries no colon and the tag (if any) matches
`[\w.-]+`, so `TAG_PATTERN` extracts a group that pattern already proved
exists in this shape. It does not re-validate the reference.

Ghost's admin API reports a bare three-part semver ("6.55.0"). The estate's
own pin also carries a base-image suffix ("-alpine") that Ghost never reports
about itself, so only the semver prefix of the tag (`SEMVER_PREFIX`) is ever
comparable to what the instance says.

## When the answer is `null`

`intendedGhostVersion` returns `null` for two different, equally honest cases:
the image has no tag at all (the tag group of `validateDigestPinnedRef` is
optional, so a bare `name@sha256:...` is a valid descriptor), or the tag
carries no recognisable semver prefix. Callers must treat `null` as "we don't
know what this descriptor intends", never as a mismatch: an intent this
function cannot read is not evidence the running instance is wrong.
