# Changelog

All notable changes to `@branchleft/ghost-platform-render-core` are recorded here.

## Unreleased

- **New, for a caller of `renderMailSpoolStack()`:** the optional `form` field (`'demo'` or `'customer'`). Absent is `demo`, so every existing render is byte-identical. `customer` renders the customers' host: the 64 slot numbers 30000 to 30063, each network with its fixed `/29` from `10.231.204.0/23` (`mailSpoolCustomerSubnet`), and the drain token as `SHIM_DRAIN_TOKEN_SHA256`. `assertSpoolPosture` takes the form as an optional fourth argument. See `src/spool.md#the-two-host-forms`.

- **Rendered output changed:** the default footer credit reads "Published on PublicPress. Powered by Ghost." (the owner's wording) instead of "Powered by PublicPress. Published with Ghost.". The same two links (PublicPress and Ghost) and the same segment shape; only the `text` values of segments 0, 2 and 4 change. `ghost-settings.json` goldens and the bundled-theme partial follow.

## 0.17.0

### Minor Changes

- 5cc11ce: A demo descriptor may carry `mail.trust`. A trusted trial's sign-up is invite-only; an untrusted trial's site says why its mail is not sent.

### Patch Changes

- 759c489: A gateway tenant's Ghost container mounts its read-only gateway CA volume at `/var/lib/ghost/gateway-ca`, so `NODE_EXTRA_CA_CERTS` points at a file that exists.

## 0.16.0

### Minor Changes

- f06b0bb: One image check switch: trial logos and the owner's blog gate read one picture check setting.

### Patch Changes

- 395f827: Trusted pictures: the `trusted-pictures` verdict source is accepted in the descriptor, and renders the images-feature switch only.

## 0.15.0

### Minor Changes

- a22210a: The demo host's mail spool takes its drain token as `SHIM_DRAIN_TOKEN_SHA256`, the SHA-256 of the token, the same as the customers' host, and no longer the plain `SHIM_DRAIN_TOKEN`. The posture check refuses the plain token on either form. Both goldens pin the image that reads a hash (`mailgun-shim` `02f1abd4`); the demo spool proof passes the hash and keeps the plain token only as its bearer.

### Patch Changes

- 069d7fb: A demo's sign-up pop-up shows the approved trial line, and its sign-up checkbox is never required.

## 0.14.1

### Patch Changes

- aff35c6: A gateway tenant's Ghost now sets `NODE_EXTRA_CA_CERTS` to the storage gateway's CA file, so its uploads can reach the gateway over TLS. The file is placed on the app host by the controller in a later part; until then Node only warns.

## 0.14.0

### Minor Changes

- 4a8eadd: Additive: an optional `siteTitle` field on a demo descriptor, the publication name a trial site opens with. A tenant descriptor refuses it. Nothing renders from it, and a descriptor without it renders exactly what it rendered before.

## 0.13.0

### Minor Changes

- 7ae09ce: **Breaking, for a caller of `render()` with a production verdict source:** `RenderOptions.verdictHopGid` is now required. A render that names the production verdict source fails without it. The verdict host end's inbound socket lives in the slot's own subpath of the machine's hop volume, and the sidecar takes the hop group as its only supplementary group.

### Patch Changes

- 947793a: `activitypub` is now a reserved infrastructure name: it is refused as a tenant slug.
- 7ae09ce: A site rendered with a `blocked` or `granted` code injection now carries `hostSettings__settingsOverrides__codeinjection_head` and `hostSettings__settingsOverrides__codeinjection_foot` set to the empty string, so Ghost shows its two site-wide code-injection boxes as empty and read-only in Admin. A `managed` site renders neither key.
- a4f706f: Documentation only: a demo may name the `production` verdict source (#1780). `validate()` accepts it, and the broker sets it on a demo only once a verdict host runs for that slot.
- 04ac691: A demo may now name `safety.verdictSource: "production"`; naming it renders the production verdict source for that demo. Nothing sets it yet, so no rendered demo changes. A demo still refuses `safety.inbound`, and still refuses the in-process fake source.
- 5977c68: A demo's rendered container now carries its slug as `BRANCHLEFT_DEMO_SLUG`; the demo's UUID is not put in the container, and a paying tenant's container is unchanged.
- f8da507: No shipped change: a sabotage test proves that validate() refuses a demo that says federation on. The gate needs a changeset for any render-core change.
- 5d3a382: The footer credit segments now read "Published on PublicPress. Powered by Ghost.", matching the partial the image ships.
- 7a6d63e: The storage gateway's descriptor now takes each upload whole and refuses one sent in pieces, and its split threshold follows the upload ceiling.
- 7de31a8: `render()` takes a `mailHeld` option. With it, a queue-transport tenant with mail enabled renders Ghost's `stub` mail transport and no SMTP key, so a site made for a move sends no mail until it is published. Absent or `false` renders as before.
- 3983f82: The verdict host sidecar's entrypoint now names the path the image holds.
- 63d498b: A site is rendered with Ghost's `sendWelcomeEmail` set to false, so the set-up route no longer sends the owner Ghost's own welcome email, for a trial or a paying tenant.

## 0.12.0

- **Breaking, for a caller of `validate()` or `validateTenantStack()`:** a tenant is named by its record in
  the portal database, `options.tenantRecord` (`{ tenantId, slug }`, type `TenantRecord`), never by a
  repository. `options.claimantRepo` is removed and refused if passed. `SlugClaimant`'s tenant variant
  carries `record` in place of `repo`, and the registered-name and tenant-zero checks match on the
  record's slug. When a record is given, the descriptor's slug must be the record's. A new
  `validateTenantRecord` checks a record's shape. Rendered output is unchanged: tenant zero's goldens
  are byte-identical. See `src/naming.md#the-tenant-record`.

## 0.11.0

- **Breaking, for a reader of `ghost-settings.json`:** `footerCredit` is now a list of `segments`
  (`{ text, url? }`) in place of one `text` and one `url`, and `keepGhostCredit` is `false`, not `true`.
  The segments read "Powered by PublicPress. Published with Ghost." (the owner's wording) with
  PublicPress linking to `https://publicpress.co.uk/` and Ghost to `https://ghost.org`; the credit
  carries the one Ghost link, so a theme prints it in place of its own Ghost line. The placeholder
  constants `FOOTER_CREDIT_TEXT` and `FOOTER_CREDIT_URL` are gone; `FOOTER_CREDIT_SEGMENTS` and the type
  `FooterCreditSegment` replace them. No other artefact changes, and the schema `version` stays 1. A
  consumer that pins an output diff sees only the `settings.footerCredit` paths change. See
  `src/settings.md`.
- **Hardening (no change to rendered output):** `assertRuntimePosture` now refuses `extends` on any
  service, resolves a top-level volume's `name:` before judging a mount of the verdict volume, and
  compares a mount target with its `.`, `..` and repeated or trailing slashes resolved.

## 0.10.0

- **Additive:** an optional `mail.bulk` (`{ endpoint, domain, credentialRef }`) names a
  provider-neutral bulk-mail endpoint for a paying tenant with an SMTP transport. It renders
  `bulkEmail__mailgun__baseUrl` and `bulkEmail__mailgun__domain`, and `bulkEmail__mailgun__apiKey` as
  a reference to the secrets-file key `credentialRef` names (which `renderSecretsTemplate` lists).
  An absent `bulk` means the host's own mail spool and the key `GHOST_BULK_EMAIL_API_KEY`, so a
  descriptor written before this field renders byte-identical artefacts (golden test). `validate()`
  refuses a non-https or non-origin endpoint, a malformed domain or key name, a stray key, a demo,
  mail off, and a `queue` transport. New exports `BulkMailSpec`, `BULK_CREDENTIAL_REF_PATTERN`,
  `BULK_DOMAIN_PATTERN` and `MAX_BULK_DOMAIN_LENGTH`. The schema `version` stays 1 and the set of
  rendered environment names is unchanged. See `src/mail.md#bulk-endpoint`.

## 0.9.0

- **Additive:** an optional `activitypub` field on the tenant descriptor, `{ kind: 'off' } | { kind: 'on' }`.
  An absent field means off, as it does for `analytics`, and renders exactly what 0.8.0 rendered (the
  golden fixtures do not change). `on` unlocks Ghost's ActivityPub setting: `environment.ts` omits
  `hostSettings__limits__limitSocialWeb__disabled` and `settings.ts` sets `social_web` true. `validate()`
  refuses `on` for a demo. `federationEnvironment()` and `federationOn()` are the single definition
  reconcilers share. See `environment.md#social-web-lock`.

## 0.8.0

- **Additive:** a named sending-domain exception for tenant zero. The owned-domain refusal now allows
  exactly `blog.branchleft.co.uk`, for the tenant whose register name is `blog` and whose claimant
  repository is that entry's repository, in both `mail.identity.domain` and `hostname.fqdn`. A
  subdomain, a sibling or any other tenant on an owned domain is still refused. The exception is in
  code, not configuration. `validate.md` documents it.
- **Fixed:** `assertRuntimePosture()` refuses a non-sidecar service that mounts a verdict or journal
  volume at any target, in short or long syntax, and `volumes_from` is a forbidden service key. The
  check keyed on the mount target only, so `ghost-<slug>-verdict:/elsewhere` and `volumes_from:
  [verdict-host]` passed. No rendered stack emitted either shape; this closes the gap for a later
  change.

## 0.7.0

- **Additive:** `renderSettings()` names `footerCredit` (`text`, `url`, `keepGhostCredit: true`) in
  `ghost-settings.json` for every kind: the default footer credit that extends Ghost's own
  "Powered by Ghost". `text` and `url` are the placeholders `FOOTER_CREDIT_TEXT` and
  `PUBLICPRESS_MAIN_SITE_URL` until the owner supplies the copy; Ghost's credit stays. New exports
  `FOOTER_CREDIT_TEXT`, `FOOTER_CREDIT_URL` and `FooterCreditSettings`. The `ghost-settings.json`
  goldens gain the key; code injection is unchanged.
- **Additive:** a descriptor that names `safety.verdictSource: "production"` now also renders a
  `verdict-host` service in the slot's stack, from the same `${IMAGE}` as Ghost, with
  `network_mode: none`: the container has a loopback interface and nothing else, so it has no
  gateway, no address on any bridge and no route off the machine, and nothing on the app host can be
  reached from it, not even a service that listens on every address. (An `internal: true` bridge
  network was the first design and is not used: Docker still gives the host that bridge's first
  address, which answers for such a service.) It publishes no port, and carries `read_only`,
  `cap_drop: ALL`, `no-new-privileges` and its own limits. It runs as `user: "<uid>:<uid>"` and is
  given `VERDICT_HOST_SOCKET_UID` and `VERDICT_HOST_SOCKET_GID` of the same slot uid, which the host
  end requires. It mounts the verdict volume read-write (Ghost keeps it read-only) and a second
  external volume, `ghost-<slug>-verdict-journal`. `assertRuntimePosture` refuses a sidecar that has a
  published port, any network or `networks`, a `network_mode` other than `none`, or that a Ghost
  service shares the namespace of; a verdict volume with no sidecar; and Ghost mounting it without
  `:ro`. New export `verdictJournalVolumeName`. Absent or `"none"`, every artefact is byte-identical
  to before. No Docker version beyond the Compose one the app hosts already run is needed.
  See src/compose.md#the-verdict-host-sidecar.
- **Rollout:** with the switch on, the stack needs the journal volume to exist, and an image that
  carries the host end at `/opt/branchleft/scanning-storage/verdict-host/main.js` (the image does not
  yet), a verify key and an inbound port. Until then the sidecar does not start, and every upload is
  held, never served. Do not set the switch on a descriptor before they exist.

- **Additive: storage gateway media.** `media.kind: "gateway"` (`endpoint`, `region`, `shard`,
  `folder`, `resize`, `srcsets`) renders Ghost's `S3Storage` against the storage gateway:
  `endpoint` the gateway, `forcePathStyle: true`, `bucket` the shard, `tenantPrefix` the tenant's
  opaque folder and `cdnUrl` the new `zones.mediaOrigin`, the platform's own media address. The
  secrets template names `GHOST_STORAGE_GATEWAY_KEY_ID` and `GHOST_STORAGE_GATEWAY_SECRET`, never a
  `GHOST_S3_*` key. A folder that equals or contains the slug, a missing folder, a per-tenant or
  slug-bearing shard, and a gateway descriptor with no `zones.mediaOrigin` are refused. The rendered
  identity gains `mediaFolder` for a gateway descriptor only. New exports
  `GATEWAY_FOLDER_PATTERN`, `bareHttpsOrigin`, `validateMediaFolder`, `validateMediaShard`. Every
  `local` and `s3` artefact is byte-identical (the goldens are unchanged). See
  src/media.md#the-tenant-folder.
- **Rollout:** `s3` stays for the demo-tenant slot until the gateway is live; the descriptor's
  `media.kind` is the switch. Do not set `gateway` on a descriptor until the gateway answers on
  `media.endpoint`, the tenant's folder has a minted credential, and the edge serves
  `zones.mediaOrigin`, or uploads fail and published images do not load.

- **Additive:** `tenantEnvironment()` renders `privacy__useGravatar: false` for every tenant, so
  Ghost no longer builds a Gravatar address from a hash of a member's email and Portal's account
  page sends nothing about a reader to Gravatar. Every compose golden gains the one line; no other
  artefact changes. Ghost changes the avatar a member sees from a Gravatar picture to its initial.
- **Additive:** `renderSettings()` names `heading_font` and `body_font` as `''` (Ghost's
  "Theme default") in `ghost-settings.json`, so a reconciler that applies the artefact clears a
  font chosen in Ghost's Design settings, which would otherwise make Ghost link a stylesheet from
  `fonts.bunny.net` into every page. Both keys are in Ghost's Admin API settings allowlist. The
  `ghost-settings.json` goldens gain the two keys; no other artefact changes.

## 0.6.0

0.5.0 was never published, so 0.6.0 is the first release that carries the 0.5.0 changes too.

- **Additive:** `tenantEnvironment()` takes an optional fifth argument,
  `widgets: WidgetSource` (`'cdn'` or `'own-origin'`), and `render()` takes it as
  `options.widgets`. Absent or `cdn`, every artefact is byte-identical to before
  (the committed goldens are unchanged). With `own-origin`, the seven Ghost widget
  address keys (`portal__url`, `sodoSearch__url`, `sodoSearch__styles`,
  `announcementBar__url`, `comments__url`, `adminToolbar__url`, `signupForm__url`)
  render as `<siteUrl>/bl-assets/<file>`, with `client_sentry__disabled=true`
  beside them, and (unless `options.blockThirdPartyIntegrations` is `false`, a
  sixth `tenantEnvironment()` argument) `hostSettings__settingsOverrides__firstpromoter`
  and `hostSettings__settingsOverrides__transistor` set to `false`, which removes
  FirstPromoter and Transistor for the tenant and makes both read-only in Admin.
  New exports `OWN_ORIGIN_WIDGETS`,
  `WIDGET_ASSET_PATH_PREFIX` and `WidgetSource`. See
  src/environment.md#widget-origin.
- **Rollout:** do not pass `own-origin` for a tenant until its edge serves
  `/bl-assets/*` with the pinned widget files, or Portal and search stop loading.

- `assertSpoolPosture` refuses `enable_ipv6` on any network the spool joins
  (anything but absent or a literal `false`), so a spool network cannot be given
  an IPv6 route the IPv4-only reasoning does not cover. The renderer never sets
  it, so no rendered spool file changes.

## 0.5.0

**The descriptor can name the production verdict source.**

- **Additive:** `safety.verdictSource` is optional, `"none"` or
  `"production"`. With `"production"`, a paying tenant's environment renders
  `storage__<feature>__verdictSource=production` and
  `storage__<feature>__verdictSocketPath=/var/lib/ghost/verdict/verdict.sock`
  for all three features, and both colours mount the slot's own
  `ghost-<slug>-verdict` volume read-only at `/var/lib/ghost/verdict`.
  Absent or `"none"`, every artefact is byte-identical to before (the goldens
  are unchanged). Any other value is refused, and a demo that names
  `"production"` is refused. New exports `verdictVolumeName` and
  `VerdictSourceKind`; `ComposeStackArgs` takes an optional `verdictVolume`.
  See src/environment.md#verdict-source and src/compose.md#the-verdict-volume.
- **Rollout:** the volume is `external`, and nothing listens on the socket
  until the slot's verdict host end runs. Do not set the switch on a
  descriptor before both exist, or uploads are held, never served.
- **Additive: the host end's inbound listener.** `safety.inbound`
  (`{ port, tls: "pinned-private" }`) is optional and needs
  `verdictSource: "production"`. A paying tenant then also renders
  `VERDICT_HOST_INBOUND_PORT` and `VERDICT_HOST_INBOUND_TLS`. No address and no
  key or certificate path is rendered. New export `VerdictInboundSpec`. See
  src/environment.md#verdict-source.

**The strict content policy can carry Stripe.**

- **Additive:** `renderEdgeSiteBlock()` takes an optional fifth argument,
  `payments: PaymentsCsp` (`{ kind: 'stripe' }` or `{ kind: 'none' }`), and
  `render()` takes it as `options.payments`. Absent or `none`, the policy is
  byte-identical to 0.4.0 (pinned in `test/edge.test.ts`). With `stripe`, the
  origins in `src/payments-origins.json` are added to `script-src`, and to an
  explicit `frame-src 'self' ...` (and `connect-src 'self' ...` if a
  re-measurement ever finds one), because `default-src` no longer covers them.
  Today that is `https://js.stripe.com` in `script-src` and `frame-src`.
- The origins are **measured, not written**: `payments-origins.json` is produced
  only by `csp/derive/derive-payment-origins.mjs` from a real browser's report
  against the real Stripe.js, and checked by `csp-checkout-gate.py --derive`.
  `render-core` validates every origin on use (`validatePaymentOrigin`): a bare
  https origin on `stripe.com` or `stripe.network`, no wildcard, port or path.
  New exports `PaymentsCsp`, `PAYMENTS_CSP_NONE` and `validatePaymentOrigin`.
- **Rollout:** nothing passes `payments: stripe` yet, so no rendered tenant
  artefact changes with this release. A consumer that wants the allowance needs
  this release and a call that passes it; consumers lag a release by one day.
  See src/edge.md#the-payments-allowance.

**The mail spool can serve the outcomes route.**

- **Additive:** `MailSpoolStackArgs` takes an optional `drainOutcomes`. When
  `true`, `renderMailSpoolStack()` renders `SHIM_DRAIN_OUTCOMES: 'true'` in the
  spool service's `environment:`, straight after `SHIM_DRAIN_HOST`, so the
  shim registers `POST /drain/outcomes` and the collector's dropped-recipient
  reports stop answering 404. Absent or `false`, every spool file is
  byte-identical to 0.4.0 (pinned against the committed demo1 golden).
  `mailSpoolNeedsDrainOutcomes(mails)` is true when any of the host's `mail`
  specs has a `sweego` route. A non-boolean `drainOutcomes` is refused.
- `assertSpoolPosture(document, drainPort, expectOutcomes?)` refuses
  `SHIM_DRAIN_OUTCOMES` as anything but the string `true` (not `True`, `1`, a
  YAML boolean or an empty string) and, when `expectOutcomes` is given, a file
  that disagrees with it. New exports `MAIL_SPOOL_DRAIN_OUTCOMES_KEY`,
  `MAIL_SPOOL_DRAIN_OUTCOMES_VALUE` and `mailSpoolNeedsDrainOutcomes`. See
  src/spool.md#the-outcomes-route.
- **Rollout:** a consumer on an earlier release renders no such key; a host with
  a Sweego tenant needs this release and a call that passes
  `mailSpoolNeedsDrainOutcomes`. No `render()` artefact changes.

## 0.4.0

**The descriptor can name a mail route.**

- **Additive:** `mail.route` is an optional
  `{ primary: "mx1" | "sweego", sweegoAllowance?: integer }`.
  Absent means `mx1`, so every existing descriptor and every rendered
  artefact is unchanged. Any other value, a missing `primary` or an extra key
  is refused, and a demo whose route is `sweego` is refused as a tier
  mismatch. `sweegoAllowance`, the tenant's messages per UTC month through
  Sweego, is a positive integer required when `primary` is `sweego` and
  refused when it is `mx1`. The new types `MailRoute` and `MailRouteSpec` and
  the values `MAIL_ROUTES`, `MAX_SWEEGO_ALLOWANCE`, `DEFAULT_MAIL_ROUTE` and
  `mailRouteOf` are exported. A consumer pinned to an earlier release refuses
  a descriptor that carries one (an unknown key), so write the field only
  once that consumer is upgraded. See src/mail.md#mail-route.

**`render()` can render one running colour.**

- **Additive:** `render(descriptor, zones, themeCsp, { activeColour })` and
  `renderComposeStack({ ..., activeColour })` take an optional `'a'` or `'b'`.
  When given, `compose.yml` carries only that colour's Ghost service and the
  idle colour is omitted. When absent, every artefact is byte-identical to
  0.3.0. A value other than `'a'` or `'b'` is refused. The new type `Colour`
  and interface `RenderOptions` are exported. See
  src/compose.md#one-running-colour.

## 0.3.0

**Each Ghost container gets a 60 second stop grace period.**

- **Changed output:** every rendered `compose.yml` gains
  `stop_grace_period: '60s'` on both `ghost-a` and `ghost-b`, from the new
  constant `GHOST_STOP_GRACE_PERIOD`, so a stop no longer SIGKILLs Ghost after
  Docker's 10 second default in the middle of a send batch. A demo, a paying
  tenant and tenant zero all gain it. The mail spool is not a Ghost service
  and is unchanged. The value is provisional, pending a measured batch.
- `assertRuntimePosture()` refuses a Ghost service with no whole-seconds
  `stop_grace_period`, so dropping the line fails the render. See
  src/compose.md#the-stop-grace-period.

**The mail spool's drain listener binds one fixed address, never every interface.**

- **Changed output:** `renderMailSpoolStack()` renders `SHIM_DRAIN_HOST:
  '10.231.200.2'` in the spool's `environment:`. The drain network gains
  `ipam: {config: [{subnet: '10.231.200.0/29', gateway: '10.231.200.1'}]}`. The
  service's `networks:` changes from a list to a map: the drain network carries
  `ipv4_address: '10.231.200.2'`, and each tenant network carries
  `aliases: ['mail-spool']`. The image line, the ports and every other key are
  unchanged.
- New exports `MAIL_SPOOL_DRAIN_SUBNET`, `MAIL_SPOOL_DRAIN_GATEWAY` and
  `MAIL_SPOOL_DRAIN_ADDRESS`. `assertSpoolPosture()` now also refuses a drain
  port with no host, a wildcard host, any host but the fixed address, an ipam
  pool other than the fixed one, and an `ipv4_address` that differs from the host.
- **Rollout:** move the rendered file and the mailgun-shim image digest together,
  in one gated apply. A shim image built from at least ghost-platform 09a9f61
  refuses to start from a file with no `SHIM_DRAIN_HOST`; an older image ignores
  the host and keeps listening on every interface. Re-rendering with this
  release against the old pinned image is safe but fixes nothing. A deployed
  drain network was created without a fixed pool, so the gated apply has to
  recreate it; that step is not exercised by this change. See
  src/spool.md#the-drain-port.

**A demo slot cannot connect a real Stripe account.**

- **Changed output:** a demo's `environment:` gains
  `hostSettings__limits__limitStripeConnect__disabled: true`, in both colours.
  A paying tenant's output, and tenant zero's, are unchanged.
  `tenantEnvironment()`'s descriptor argument must now carry `kind`.
- **Rollout:** the key is only partial protection without the Ghost image's
  Stripe overlay, and the overlay is inert without the key. Promote the
  rebuilt Ghost image to the demo host first; only then publish this release
  and roll the broker onto it. Never render the key onto an image that lacks
  the overlay. Existing slots pick the key up when re-rendered and recreated.
  See src/environment.md#stripe-connect-limit.

**Each demo slot authenticates to the mail spool as its own credential domain.**

- **Changed output:** a demo's `mail__options__auth__user` and
  `bulkEmail__mailgun__domain` change from the shared `<demoMailDomain>` to
  `slot-<uid>.<demoMailDomain>`. `mail__from`, `members_support_address` and DKIM
  are unchanged. A paying tenant's output is unchanged.
- New export `credentialDomainOf(identity, zones, uid)`. `tenantEnvironment()`'s
  descriptor argument must now carry `uid`.
- **Rollout:** a slot rendered with the new username before its spool row exists
  gets 401 on every send. Before deploying a package carrying this change to a
  demo host, register one row per slot with the shim CLI
  (`register slot-<uid>.<demoMailDomain> --sender-domain <demoMailDomain>`) and
  write each printed key into that slot's `/etc/branchleft/<slug>.env` as
  `GHOST_BULK_EMAIL_API_KEY`. Remove the old shared `<demoMailDomain>` row
  afterwards. See src/mail.md#credential-domain.

**A registered tenant name is taken only by its own repository.**

- **Breaking: `validate()` and `validateTenantStack()` refuse a registered
  tenant name unless the caller says it runs in that name's repository.** They
  take a new third argument, `options.claimantRepo`; omitted, tenant zero's
  slug (`blog`) is refused for a tenant descriptor, and a demo descriptor is
  refused it always. A caller that validates tenant zero must pass
  `{ claimantRepo: 'branchLeft/ghost-tenant-blog' }`. An unregistered slug is
  unaffected, and `render()` has no caller identity so it is unchanged.
- `validateSlugAvailability(slug, claimant?)` takes the same check as an
  optional second argument; without one, behaviour is as before.
- New exports `TENANT_NAME_REGISTER`, `RegisteredName`, `SlugClaimant` and
  `ValidateOptions`. `RESERVED_STACK_NAMES` is now derived from the register's
  infrastructure entries, with the same six names as before. The block in
  `naming.ts` is generated by `scripts/sync-tenant-name-register.py` from
  `registers/tenant-names.json`; do not edit it by hand.

**A paying tenant's scanner health export is switched on, into a volume of its own.**

- **Changed output:** a paying tenant's environment gains six keys:
  `storage__<feature>__metricsTextfilePath` (`/var/lib/ghost/metrics/scanner.prom`)
  and `storage__<feature>__metricsTenant` (the slug), for each of `images`,
  `media` and `files`. A demo gains none.
- **Changed output:** a paying tenant's `compose.yml` gains the service volume
  `ghost-<slug>-metrics:/var/lib/ghost/metrics` (read-write) on both `ghost-a`
  and `ghost-b`, and declares that volume `external: true`. A demo gains neither.
- **Changed output:** the `provision.sh` comment of a paying tenant says "three
  named volumes" instead of "two". The command line is unchanged.
- New export `metricsVolumeName(slug)` (`ghost-<slug>-metrics`).
- **Rollout:** the volume is `external`, so a host without it cannot start the
  stack. Before a package carrying this change is deployed to a host, re-run
  `app/provision/provision_tenant_volume.py` for each existing tenant on it
  (idempotent; it creates only the missing volume). The tenant image must carry
  the adapter's unique temporary-name write with or before that deploy, because
  both colours write into this one directory.

**The Network tab is hidden on every tenant.**

- **Changed output:** every rendered `compose.yml` gains
  `hostSettings__limits__limitSocialWeb__disabled: true`, which locks Ghost's
  ActivityPub setting.
- **Changed output:** `ghost-settings.json` gains `social_web: false`, and
  `GhostSettings` gains the `social_web` field.

**Changed output:** a `queue`-transport tenant or demo with mail enabled gains
three Ghost mail environment keys (`mail__options__connectionTimeout`,
`mail__options__greetingTimeout`, `mail__options__socketTimeout`; 5000, 5000
and 10000 milliseconds), so a silent mail spool fails a reader's request in
seconds instead of minutes. `smtp` transport output is unchanged.

**The mail spool serves `/drain` on its own listener, not the one tenants reach.**

- **Changed output:** the spool service's environment gains
  `SHIM_DRAIN_PORT: 8081` beside `PORT: 8080`, and its published port is
  `127.0.0.1:<drainPort>:8081` instead of `127.0.0.1:<drainPort>:8080`.
- New export `MAIL_SPOOL_DRAIN_CONTAINER_PORT` (8081).
- `assertSpoolPosture` refuses a spool whose `PORT` is not 8080 or whose
  `SHIM_DRAIN_PORT` is not 8081, so `/drain` can never stay on the
  tenant-facing listener. The digest-pin rule is unchanged.
- Needs a mailgun-shim image that reads `SHIM_DRAIN_PORT`; pin one built from
  `12e983d` or later.

## 0.2.0

**A paying tenant's owner address reaches the host only through the secrets
file, never through a descriptor a tenant repository commits.**

- New `TenantStackDescriptor`: `TenantDescriptor` without `ownerEmail`. It is
  what a paying tenant's repository commits and the Pulumi component takes.
- New `validateTenantStack(descriptor, zones)`: `validate()` for that shape.
  It refuses a descriptor that still carries `ownerEmail`, without echoing
  the value, and refuses any kind but `tenant`.
- New `validateOwnerEmailSecret(value)`: the address's shape check for a
  value that arrives as a secret. A refusal names the key and withholds the
  value, because a deploy log prints it in plain text.
- **Changed output:** `SECRET_ENV_KEYS` gains `ownerEmail`
  (`GHOST_OWNER_EMAIL`), and a `tenant`-kind `secrets.env` template names it
  last. Compose never references it, so it stays in the root-only secrets
  file and never reaches a container. A demo's template is unchanged.
- `render()` and `renderSecretsTemplate()` take a `TenantStackDescriptor`. A
  full `TenantDescriptor` is still accepted, and renders identically.
- `validate()` and `TenantDescriptor` are unchanged. A demo keeps its owner
  address inline, held by the broker.
- A sentinel test checks that no artefact of any kind contains the owner
  address.

## 0.1.1

**`blog`, tenant zero's own slug, is no longer a reserved stack name, so the
live blog's descriptor validates and renders.**

- `RESERVED_STACK_NAMES` no longer contains `blog`. 0.1.0 reserved it, so
  `validate()` and `render()` refused the live blog's slug, which
  `infra/tenant/naming.md` says must stay unreserved. No other name changed:
  `website`, `edge`, `db`, `monitoring`, `nextcloud1` and `mail-spool` are
  still refused.
- The list is pinned by a test to `infra/tenant`'s own list plus `mail-spool`.

## 0.1.0

First release: the tenant descriptor, its validation and the renderers.
