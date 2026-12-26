# descriptor.ts

## The tenant descriptor

The one schema both reconcilers (the Pulumi component, via CI, for paying
tenants; the broker, via HTTP, for demos) render from.

Every difference between a demo, an entry tenant and a professional tenant is
a tagged union variant, never an absent field — an optional field would let
two descriptors differ by omission, which is how promotion quietly becomes a
migration instead of a re-point. `validate()` in `./validate.ts` is the only
place the cross-field rules are checked; a caller that re-implements one of
them is exactly the failure mode this shared core exists to remove.

## Sending identity spec

The descriptor's sending identity: "a local part per demo, not a subdomain
per demo". A demo's own arm carries only the local part that makes one
slot's address distinct on the one domain every demo shares (`ZoneConfig`'s
own `demoMailDomain` in `./validate.js` — never a field here, or a demo could
carry a domain of its own by construction, which its containment argument
forbids). A tenant signs its own domain instead, and needs the DKIM selector
that domain's DNS record names — `demo` has no field for either, so
`validate()`'s unknown-key check refuses a demo carrying one at all, not
merely a demo whose selector or domain happens to be wrong.

## Break-glass spec

The break-glass triple this schema carries: the broker's Ed25519 public key,
the tenant name a token's `aud` must equal, and the one identity the adapter
is allowed to produce a session for. Derived, like `codeInjection` — nobody
hand-sets these three, and `validate()` refuses a descriptor carrying one or
two of them (`enabled` requires all three; there is no partial variant to
construct). `disabled` for every demo: a demo visitor already holds admin on
their own disposable slot, so there is nothing for a support identity to
reach that they cannot already reach — see `checkTierVariants` in
`./validate.ts`.

## Tenant stack descriptor

`TenantDescriptor` without `ownerEmail`: the shape a paying tenant's own
repository commits and the Pulumi component validates, with
`validateTenantStack()` in `./validate.ts`. The owner's address is a
person's, and a tenant repository holds no personal data, so for a paying
tenant it travels as a secret beside the descriptor. `render()` names it in
the `secrets.env` template as `GHOST_OWNER_EMAIL`, and it reaches the host
only in `/etc/branchleft/<slug>.env`. Nothing renders its value, for any
kind: no artefact contains it, which `test/owner-email.test.ts` checks with a
sentinel address.

A demo keeps `ownerEmail` inline. The broker holds it in its own store and
never commits it, and it creates the owner from it. A promotion's
`transform()` still returns a full `TenantDescriptor`, and the caller removes
`ownerEmail` before the result goes into a tenant repository.

## Gateway media

`media.kind: "gateway"` is a paying tenant's media as one folder in a shared
shard bucket, reached through the storage gateway with a key the gateway
mints. It carries the gateway's https `endpoint`, the `region`, the `shard` the
folder was assigned to and the tenant's opaque `folder`. It carries no bucket
of its own and no Hetzner key: `render()` names
`GHOST_STORAGE_GATEWAY_KEY_ID` and `GHOST_STORAGE_GATEWAY_SECRET` in the
secrets template instead of the two `GHOST_S3_*` keys. See
media.md#the-tenant-folder and media.md#the-two-object-storage-kinds.

## Site title

`siteTitle` is the title a trial site opens with: the publication name the
visitor typed on the trial form, copied exactly as typed. It is optional, and
only a demo may carry it. A `kind: "tenant"` descriptor, and so a tenant stack
descriptor, is refused with it. Absent means no title is set here, and every
descriptor written before the field existed is still accepted unchanged.

It is prospect data, held beside `ownerEmail` on the demo side and never
committed by a tenant repository. The value is checked by `validateSiteTitle()`
in `./brand.ts`: one non-empty line, with no control character and no line
separator, no white space at either end (refused, never trimmed away), and at
most `SITE_TITLE_MAX` characters counted by code point. That limit is the trial
form's own `NAME_MAX` in `portal/data/src/demoRequest.ts`, which it counts the
same way. A refusal names the field and the rule and never repeats the value.

`render()` reads nothing from it: no environment variable, no compose line and
no Caddy line. Its only effect is on the descriptor hash the broker computes,
which covers every field present, so a descriptor without `siteTitle` hashes
exactly as it did before.

Schema version: no bump. The field is additive and optional, as `analytics`
and `activitypub` were: `CURRENT_SCHEMA_VERSION` stays at 1.
