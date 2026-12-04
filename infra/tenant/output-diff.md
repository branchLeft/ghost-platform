# output-diff.test.ts

## The reviewed output diff

The story's original Done criterion was byte-identical output for tenant zero
before and after the rewiring. The owner replaced it on 2026-10-03 with a
reviewed, intentional output diff: every changed value is listed and tied to a
ratified decision, and anything untied blocks.

`test/golden/tenant-4.0.0/` is the **before**: the literal output of the
4.0.0 component (the version tenant zero's stack pins), rendered under Pulumi
mocks from the `v4.0.0` tag's `infra/tenant` source with the configuration in
`test/fixtures.ts#tenantZeroEquivalent` expressed as 4.0.0 arguments, and
placeholder secrets. Recorded, not re-rendered at test time, because two
versions of one package cannot both be installed here.

The **after** is this component, given the same configuration as a
descriptor. `test/diff.ts` flattens both sides into paths (the Compose file
parsed, plus its comment lines; the secrets file by key; the identity; the
scalar outputs) and lists every path that was added, removed or changed.
`test/golden/reviewed-output-diff.json` is that list, each entry carrying the
decision it is tied to. The test fails on a change missing from the list, on
a listed change that no longer happens, and on an entry naming no ratified
decision.

## Decisions

- **`blue-green`**: blue/green applies to every kind (LLD-1, render core
  `compose.md#two-services-not-one`). The one `ghost` service becomes
  `ghost-a` and `ghost-b`, publishing the descriptor's `ports.a` and `ports.b`.
  Every `services.ghost.*` value moves to `services.ghost-a.*` unchanged except
  where another decision below changes it, and `ghost-b` is its twin on
  `ports.b`.
- **`one-colour-at-a-time`**: the owner's Mode A ruling of 19 November
  a tenant never has two Ghosts running, because
  two Ghosts on one database send a newsletter or a welcome mail twice. The
  document carries one colour, `ghost-a` unless `activeColour: 'b'`, so
  `compose.serviceNames` reads `ghost-a`, not `ghost-a,ghost-b`. `ghost-b` is
  still the same service on `ports.b`; the colour-B test renders it.
- **`scanning-wrapper`**: every tier runs the scanning check and neither may
  be silently unprotected (LLD-7 S1b). `storage__active: S3Storage` and its
  `storage__S3Storage__*` keys become the scanning adapter, wrapping
  `S3Storage`, for each of images, media and files.
- **`mail-spool`**: one mail spool per host serves the Mailgun-shaped API
  (LLD-6 §03), and member mail is sent as the tenant's own sending identity.
  `bulkEmail__mailgun__baseUrl` points at the host spool, not the central
  mail host, and `mail__from` is the render core's sending address. Since
  render core 0.1.1, both colours also join the tenant's own internal network
  to the spool, `branchleft-mail-<uid>`, declared external, and the base URL
  is the spool's service name on it.
- **`single-renderer`**: the component renders nothing itself (this story's
  Done criterion; LLD-1 §05). Comment-only lines in the Compose and secrets
  headers are now the render core's wording.
- **`render-core-artefact`**: outputs that exist because the render core
  returns seven artefacts, not three: `provisionScript` replaces
  `hostProvisioningCommand`, and `imageEnvFile`, `edgeSiteBlock` and
  `ghostSettings` are new.
- **`owner-address-secret`**: the owner's email address is a person's, so it
  is never a descriptor field a tenant repository commits; it reaches the
  host only in the secrets file (index.md#the-owner-address). The secrets
  file gains `GHOST_OWNER_EMAIL`. 4.0.0 took no owner address at all.
- **`secrets-host-render`**: the component no longer fills the secrets file
  (ws#1799). Its `secretsEnvTemplate` output is the render core's template,
  key names with empty values, and the host fills it
  (index.md#secrets-on-the-host). Every `secrets.<KEY>` value therefore reads
  empty after, where 4.0.0's golden recorded placeholders.
- **`render-core-update`**: values the render core changed in its own
  releases after this baseline, adopted by raising the pin to 0.4.0. Each
  entry is a paying-tenant change recorded in `render-core/CHANGELOG.md`:
  `stop_grace_period: 60s` on the Ghost service (0.3.0); the scanner health
  export's six `storage__<feature>__metricsTextfilePath` and
  `storage__<feature>__metricsTenant` keys, the
  `ghost-<slug>-metrics` service volume, its `external` declaration and the
  `provision.sh` comment (0.3.0); and the hidden Network tab's
  `hostSettings__limits__limitSocialWeb__disabled` key and `social_web: false`
  in `ghostSettings` (0.3.0). The mail spool's drain binding, the demo-only
  keys and the 0.4.0 mail route and one-colour options change nothing in this
  diff: the spool is not a tenant artefact, the fixture is a paying tenant, and
  the new options are absent. Raising the pin to 0.6.0 (0.5.0 was never
  published) changes only the wording of two `secrets.env` header comment
  lines, which now name the host script that fills the file; the 0.5.0 and
  0.6.0 options are all opt-in and absent from this fixture. A host must have the metrics volume (re-run
  `provision_tenant_volume.py`) before a stack rendered with this pin starts.
  Raising the pin to 0.10.0 changes four more values, all from 0.7.0 and recorded in
  `render-core/CHANGELOG.md`, ratified as the Desk card on ws#1762 recommended: `privacy__useGravatar:
  false` on the Ghost service, so Ghost builds no Gravatar address from a member's email and Portal sends
  nothing about a reader to Gravatar; and, in `ghostSettings`, `heading_font` and `body_font` as `''`,
  Ghost's "Theme default", so Ghost links no stylesheet from a third-party font host, and `footerCredit`.
  The `footerCredit` value recorded is what 0.10.0 renders: the placeholders `FOOTER_CREDIT_TEXT` and
  `PUBLICPRESS_MAIN_SITE_URL` with `keepGhostCredit: true`. The owner's wording (ws#1762, "Powered by
  PublicPress. Published with Ghost.", a link on each name) is not in 0.10.0, which holds one text and one
  link, so it is not ratified here: it needs a new render core release, and raising the pin to that
  release changes this value again, to be ratified then. Until then the tenant package must not be
  tagged from this pin: a tag publishes a package whose `footerCredit` holds the placeholders, and a
  tenant that adopts it would show them on a live site. The tag waits for the render core release that
  carries the owner's wording and the pin raised to it. The font and credit values are one path,
  `output.ghostSettings`, so they are one entry and keep its `render-core-artefact` decision, as
  `social_web` did.

## The slug

The fixture's slug is `zero`, not tenant zero's own. Render core 0.1.0
reserved tenant zero's slug in `RESERVED_STACK_NAMES`, so this component
could not render tenant zero at all; 0.1.1 stopped reserving it, and the
last test in `output-diff.test.ts` now checks that `validateTenantStack()`
accepts it. Since 0.3.0 the render core also refuses a registered name unless
the caller passes `options.claimantRepo` naming that name's own repository, and
the test checks that too. `naming.md` in this package records why that slug must stay
unreserved. The fixture stays on `zero` because the 4.0.0 baseline was
recorded with it, and the sending domain below still differs.

**The sending domain is a second difference.** The render core refuses a
tenant whose sending domain lies inside a domain the platform owns ("a tenant
signs its own domain"), so the fixture signs `zero-mail.example.test`, and the
4.0.0 baseline was recorded with the same bulk-mail domain. Tenant zero's
real sending domain sits under the platform's own domain, so moving it onto
this component also needs that sending identity settled, not only the slug.

Every other value in the fixture has the same shape as tenant zero's real
configuration, so the diff here is the diff tenant zero will see, apart from
the slug-derived names and the sending domain.
