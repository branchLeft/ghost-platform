# Changelog

## v0.6.0

### Minor

- An essentials request now records how often it is paid (monthly or yearly) and where the customer's email is sent from (ours, sweego or mailgun), both with the consent. Both are optional, so earlier requests still read.
- Each run-state record written to the state file names the tenant's slug when the register holds one, so an operator can tell which customer a stopped step belongs to.
- A file-built tenant's welcome mail is held until it is released, and a move's held mail is released by a restack step.
- A tenant can read its own open Essentials request with GET /tenants/{tenant}/promotion-requests, using its own credential. It answers 404 request-not-found when the tenant has no open request, and never another tenant's request.
- The provisioning service can write the tenant register export the ring controller reads, to the path in REGISTER_EXPORT_PATH. Off unless that variable is set; it lists only placed tenants, as tenant or demo, and refreshes at least hourly.
- A promotion request keeps at most 50 repeat consents; a repeat past that is refused with `consent-limit` (409) and not kept.
- The SSH entry transport accepts a `restack` verb, which turns a moved site's held mail transport to SMTP.
- An Essentials request with null consent cannot be approved, unless its `demo_id` is the nil UUID (a sign-up with no trial); the first consent recorded is kept and never replaced.
- A site rollout refuses a hold that is not a slug or matches no register site. A paid tenant with no image digest is skipped and counted, and a paid tenant with an approved departure is no longer selected.
- A customer who came from a trial and has no promotion id is refused before any step, with the named reason `trial-content-would-be-lost`, unless it is listed in the new `emptySiteAllowedFor` config.

### Patch

- Backup enrolment accepts a post-quantum age recipient in the result file, which the controller refused before, so the enrolment could not complete.
- A bespoke theme is installed only through the ownership guard, so a theme the tenant does not own is never written over an existing one.

## v0.5.0

### Minor

- The controller can now run the departure (removal) programs on the app host and the database host, using the `departEntry` and `sshEntry` config keys.

### Patch

- The controller refuses to start from, or keep using, an owner credential or tenant key file that another user can read; the files the control-plane role writes (root:1000 0440) are still accepted.

## v0.4.0

### Minor

- The rollout textfile gains ghost_platform_rollout_stopped_first_timestamp_seconds: the time a stop was first seen, kept across restarts while the same stop lasts, so monitoring can page once.

## v0.3.0

### Minor

- The controller can read the newest accepted Ghost release from the release records in our own storage, when a `releaseRecord` block is configured. Off by default; nothing is read without the block, and it refuses to start if its trusted keys file is missing or holds no key.
- Storage gateway settings: the controller refuses to start when `storageGateway.uploadCeilingMib` is above 128 (it is required, with no default), and each tenant's split threshold is the upload ceiling plus one byte. Tenants are re-rendered before the gateway that refuses their split uploads is deployed.
- An opt-in site rollout: with `rollout.enabled: true` and a list of site slugs, each run that completes its own work moves the listed sites, one at a time, to the newest accepted Ghost release, and sends a site back when it is unhealthy after its move. Off by default; with it off nothing is read, no host is asked, and output is unchanged.
- A customer's site is built with Ghost's own welcome email off (`sendWelcomeEmail: false`). Do not run this version until the tenant host's entry program accepts that name: an older one refuses it, and the site stops at its stack step.

## v0.2.0

### Minor

- In database mode the provisioning API now reads the register as the read-only `portal_provisioning_api` role and takes each tenant's trial id from it; a tenant with no linked trial gets 404 `demo-not-found` and cannot ask. Apply portal migration 0032 and its role provisioning before releasing this.
- Approvals can carry the portal's signature, kept in the state file under `approval_signatures`. Signing stays off until the service is wired to a key. Once the new state file is written, an older version refuses to read it.
- With signing switched on, the service signs each approval with the demo's id and site name, and the portal image holds ssh-keygen. Signing stays off unless configured.
- New optional `backupEnrolDir` setting, absent by default. When it is set, onboarding asks the host to enrol the tenant in the nightly backup and waits until the first backup is proven before it records the tenant as backed up. Install this version before adding the setting: an older bundle refuses a configuration that holds it.
- An Essentials request carries the customer's consent, a record of the exact words they ticked and when. Approval is refused with `consent-missing` for a request that has none. Asking again while a request is pending records the consent on it, and a later consent is kept beside the first.
- With `source: database`, a customer's site is titled with the publication name they gave at sign-up, and opens with their tagline when they gave one. The portal database must be at migration `0036_signup_site_words` before this version is installed, or every register read fails. The app host's `tenant_entry` program must accept the `tagline` field, and a title that is not plain ASCII, before a customer who gave either is set up.
- A database customer's stack can now be built with mail on, signed in as the site's own host and sent through the host's mail spool; with media on the storage gateway; and with a folder prefix on `s3` media so that customers sharing one bucket stay apart. Three optional `customerStack` facts carry what a gateway customer needs (`gatewayAddress`, `mediaAddress` and `gatewayRegion`), and a register row that needs a fact the configuration leaves out is refused by name, as is a media folder that is not one plain folder name.
- With `source: database` and `sshEntry`, the controller builds each customer's stack and owner from the customer's own register row, not from the test tenant's file, and confirms the row itself before any step. A new required `customerStack` section gives the facts the register does not hold (size, database host and port, object storage region and endpoint). A configuration with `source: database` and `sshEntry` refuses to start until that section is added, so add it before installing this version.
- A promotion request can be `failed`, with the step and reason it stopped at, and keeps every earlier approval, consent and failure on record. A failed request holds no live approval; asking again reopens it as pending, and approving it records a fresh approval with its own time. The state file reads requests written before these fields existed.
- Before a tenant's media key is disabled or made through the storage gateway, the controller asks the app host whether the site's secrets are already in place, and when they are, the step is done with nothing sent, so no working key is disabled. A recorded mint is not run again. If a copy is lost after the mint is recorded and before the secrets are written, `render-host-secrets` refuses by name when the secrets template names the gateway's keys, and nothing goes live. The `storageGateway` section now needs `sshEntry`, the way the app host is asked; a configuration without it is refused when read. The step's digest is unchanged.
- A tenant whose media runs through the storage gateway gets its media key from the gateway's admin interface: the `mint-media-credential` step is served by a new `storageGateway` configuration section (the admin origin, its CA file, the controller's Ed25519 key file, and the upload ceiling), and the gateway's key id and secret go into the site's secrets file from a hand-over that is discarded once the host holds them. Absent the section, the step is refused as before.
- New `requireImageBeforeDeploy` option in the `sshEntry` section, off by default. When on, the first deploy is refused unless the app host reports that it already holds the tenant image, and nothing is started; the host's `prefetch` verb is available to fetch an image ahead of time.
- New `offlineAttestation` option in the `sshEntry` section, off by default. When set, the first deploy reads the image's signed proof from the release-records bucket, checks it names the digest, and sends it to the app host's `prefetch`, which verifies it offline. A missing, oversized or mismatched proof, or a host that does not pass it, stops the deploy before anything starts.
- A promotion that fails is marked failed in the provisioning store with the step and a short reason, so the owner can approve it again; a request that is already promoted is never marked failed.
- The promotion's import steps are served on the host ports, switched off by default: with no promotion settings every promotion step refuses by name, and a direct sign-up is unchanged. Nothing runs until a promotion is configured and its request is approved.
- The promotion's bundle now goes from the demo host straight into the tenant host through a pipe, over the host's own verbs (send-bundle, discard-bundle, import-key, import-status, import-reset, import-publishing, import), with the idle limit stopping at the last byte. Switched off unless a promotion is configured.
- The promotion is wired into the controller and stays off unless a promotion directory is configured: the import and export steps, the broker drain client and the approval guard are connected, and a direct sign-up is unchanged. Every ending of a promotion that fails before publishing reopens the demo, and one that needs a person tells the owner once.
- The database settings accept `tls: "off"` when `host` is an absolute directory path (a Unix socket directory), as they already did for a loopback address, so the controller and the provisioning API can reach the portal database over a socket with no TLS.

### Patch

- The backup enrolment step keys a tenant whose publication name differs from its slot by the slot's name, the name its database is made under; no other tenant's step changes.
- A customer whose every name is one label directly under the shared sites zone is planned with its mail DNS steps not applicable, as those customers share one mail key and have no mail records of their own. Any other name keeps both steps.
