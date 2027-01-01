# provisioning-controller

The tenant provisioning controller's core, in two halves, and the command that
runs it (see "Running it"). Every side effect is a port. The programs that
serve the host entry points, the console adapter and the portal register
adapter are not here: today the command starts whatever programs a deployment
names, reads approvals and the register from files, and writes progress to
standard error.

## Part 1: planning

`planOnboarding(approvalId, ports)` returns an ordered, typed plan of every
onboarding step from one recorded owner approval and the tenant register. It
executes nothing and writes nothing.

- A tenant's owner account is created before its hostname is published: the
  edge step (`publish-hostnames`) depends on `create-owner-account`, which
  depends on the first deploy, so a fresh Ghost's setup route is never
  reachable at a published hostname by a first visitor. A failed owner step
  stops the run before the edge is asked to publish anything.
- **Steps that do not apply.** A step the register makes empty is planned in its place with a typed
  `notApplicable` reason, which is also one of its `inputs`, so its `inputDigest` is its own. The
  register's facts are: no hostnames (`publish-mail-dns` and `publish-hostnames` are
  `no-hostnames`); `mail: false` (`publish-mail-dns` is `mail-off`); every name one label under the
  sites zone, `<name>.sites.publicpress.co.uk`, with no other name (`publish-mail-dns` and
  `withdraw-mail-dns` are `shared-mail-key`, since those tenants share one mail key and have no
  mail records of their own); `mediaMode: "s3"` (the
  storage-gateway media mint is `s3-media`, and it names the placeholder secrets it stands
  in for in `inputs.placeholders`, never a value); `backups: false` (`enrol-backups` is
  `backups-off`). `mail`, `mediaMode` and `backups` default to the applicable choice when absent, so
  a register that says nothing plans every step as before. An empty hostname list is a private slot,
  not an error; a malformed hostname still is.
- The approval id is the only trigger; the tenant comes from the recorded
  approval and every input from the register. No approval, or one that does not
  cover setup, the web address and the first deploy, yields no plan.
- Each `PlannedStep` has a stable `key` (`<tenant>/<step id>`), its
  `dependsOn`, typed `inputs` (names of secrets, never values) and an
  `inputDigest`.
- **The host's port and uid are not plan inputs.** The app host allocates both under its own lock
  when it claims the slot, so neither exists when a new tenant is planned, and recording the true
  number afterwards must never change a digest. No step carries `port` or `uid`; the entry check
  does not read them; the edge step asks the host for its claim when it runs. A register that
  still holds the numbers an earlier run was planned with (the register file does) carries them
  as `legacyPlacement`, which is not an input: the plan uses it only to give each step that once
  carried them a `priorDigest`, and the executor takes a step recorded complete under that digest
  as complete (see "Resume"). A database register carries none.
- The register and the approval ledger are ports (`src/ports.ts`). The portal
  data package owns the real register but is not importable from here, so an
  adapter is needed before this runs for real.

## Part 2: execution

`executeOnboarding(approvalId, ports, options?)` runs that plan. Every call is
a fresh start or a resume.

- **Approval gate.** All three scopes are checked once before the run, before
  the state is read and before any step is planned, so one withdrawn scope (or a
  narrowed approval) refuses the whole run with no step run. Each step's own
  scope is checked before every attempt of that step, retries included
  (`src/gate.ts`). An attempt already in flight is not interrupted; the check
  comes before the next attempt. So a scope withdrawn mid-run stops the run at
  the next attempt of a step that needs it, and that step is not started. The
  run then throws, so the steps after it do not run in that call, even those in
  scopes still granted; steps already complete stay recorded. Revoking the
  approval, or re-pointing it at another tenant, is refused at the next check.
  Before the run there is no tenant to compare, so the run takes the tenant the
  ledger names when it starts. Each stop appends a `run-halted` record, tells
  the console, and throws the part 1 approval error. If the store does not
  accept that record, `StateStoreWriteError` is thrown instead.
- **Not applicable.** A step with a `notApplicable` reason is never started and calls no host.
  The executor appends a `not-applicable` record (key, digest, reason), reports `step-not-applicable`
  and goes on; `completedDigests` counts it as done, so the next call skips it under the same digest,
  and a register change that makes it apply (or not) changes the digest and stops the run
  (`input-changed`) instead of re-planning quietly. `RunResult.notApplicable` lists them.
- **Recorded state, before acting and after.** A `started` record is appended
  before a step is tried and a `complete` record before the next step starts.
  The store is append-only (`StateStore`); `FileStateStore` writes one JSON
  line per record and fsyncs before it resolves. If the history cannot be read
  the call throws `StateStoreUnreadableError` and runs nothing. If a record
  cannot be written the step is not acted on.
- **Resume.** A step recorded complete under the same `inputDigest` is skipped.
  One recorded complete under a different digest stops the run (`input-changed`,
  a `digest-mismatch` record, a `step-refused` report) and is never re-run.
  One recorded under the step's `priorDigest` (the digest it had while its inputs carried the host's
  port and uid, worked out from the numbers the register still holds for that run) is taken as
  complete under the new digest, so a run finished before those numbers left the plan reads as
  finished, nothing is sent to a host and nothing is refused. Only that exact digest is taken: a
  register changed since the run, or one that no longer holds the numbers, still stops it.
  A step that was started but not recorded complete runs again, so a host entry
  point must be idempotent on the `idempotencyKey` it is given (`<key>@<digest>`).
- **Retry.** A failing step is tried up to `maxAttempts` times (default 3) with
  doubling backoff from `baseDelayMs` (1000) capped at `maxDelayMs` (30000),
  waiting through the clock port. When attempts run out, or the host throws
  `PermanentStepError`, a `step-failed` record carries the reason and the run
  stops. Calling again retries with fresh attempts.
- **Console.** Progress is reported after the matching record is durable. It
  carries identifiers, counts and a reason, never inputs. A report that fails,
  or that takes longer than `reportTimeoutMs` (default 2000), does not stop the
  run; `reportFailures` counts them. The wait is bounded so a slow console
  cannot stretch the time between the approval check and the host call.
- **Host error text.** Only the first 200 characters of a host's error message
  are kept, after anything shaped like a secret (tokens, key blocks, URL
  passwords, values of secret-named fields, long opaque runs) is replaced with
  `[redacted]` (`src/redact.ts`). This is a backstop: adapters still must not
  put secret values in errors, and the first real adapter needs its own test.
- **State file.** `FileStateStore` creates the file private (0600) and refuses,
  on read and on append, a symbolic link, anything that is not a regular file,
  and a file other users can reach (`StateFileUnsafeError`).
- **Approval id.** The ledger's answer must carry the approval id that was asked
  for; any other answer is treated as no approval.

Ports (`src/executePorts.ts`): `hosts` (one `HostEntryPoint` per entry point,
given only the step's inputs, returns nothing), `state`, `console`, `clock`,
plus part 1's `approvals` and `register` reads. No step in the plan writes the
register, so there is no register write port.

Known limits: one executor per state file is assumed (there is no lock); a
missing state file reads as an empty history; the state file has no integrity
check beyond its permissions (anyone who can write it as the same user can
append `complete` records, and a keyed check would need a secret this package
does not hold); the plan is computed once per call, so a register change during
a run reaches no step until the next call, where the digest check refuses any
step already complete under different inputs; the approval check and the host
call are never atomic, so a revocation that lands between them is seen at the
next check.

### The app host's tenant entry point (`src/tenantEntryHost.ts`)

`TenantEntryHost` is a `HostEntryPoint` for the app host's forced command (the
`tenant_entry` role in branchLeft/shared-infra holds its verbs, order and exit
codes). It serves four steps and passes every other step to a fallback entry
point, so the owner's single approval is the only hand step for a new tenant:

| Step                   | Verbs sent                                                     |
| ---------------------- | -------------------------------------------------------------- |
| `render-host-secrets`  | `claim`, then `secrets`                                        |
| `render-compose-file`  | `stack`: three parameters (`size`, `mail`, `environment`) only |
| `create-app-host-slot` | `enable`, then `key`                                           |
| `create-owner-account` | `owner`: `colour`, `name`, `site_url`, `site_title` only       |

- **Parameters, not text.** The host builds the compose file from its own
  template, the claim's uid and ports and these parameters, and judges it. The
  adapter sends exactly `size`, `mail` and `environment` (a literal, or a
  `{ secret: NAME }` reference to a key of the secrets file); it picks those
  three fields, so nothing else a provider returns is sent. It never sends
  compose text and never an image pin: the first pin is written by
  `branchleft-deploy` after it verifies the image's attestation, in the plan's
  `first-deploy` step, which runs after `create-app-host-slot`.
- **The host's claim.** `status` carries the uid and ports `claim` gave the slug.
  `TenantEntryInputs.stack` is given them, and `claimOf(slug)` returns them to
  any deployment step that needs the host's numbers (they are not the
  register's).
- **Plan order.** `render-compose-file` depends on `render-host-secrets` and
  `create-app-host-slot` depends on it, so a unit is never enabled before its
  compose file is in place. `status`'s `stack=yes` means the compose file alone.
- **The owner.** `create-owner-account` runs after the first deploy, so a colour
  is running, and before the edge publishes a hostname. The host's own script
  makes the Ghost owner from the address in the tenant's secrets file on the
  host. The controller reads that address in one place only, the secrets step
  (`GeneratedTenantEntryInputs`, from the secrets file's `literals`), and sends it
  once, on the standard input of the host's secrets verb; it is held in no field
  and written to no log, state record or file, and a host message that quotes an
  address is masked. The owner step never sees it: its request carries a display
  name, the site's address and title, and a colour (the
  owner is in the tenant's one database, so either colour does). The adapter
  refuses, before sending, anything the host's own patterns would refuse. A
  unit not yet enabled with its secrets and stack is a permanent stop; a colour
  not yet running (`container-not-running`) and a failed script (a host with no
  owner script says `failed: program-missing`) are retried, then the step is
  recorded failed and the edge step never runs. A second request, after a lost
  reply, is answered by the script as already set up; a Ghost claimed by a
  different address fails the step. Any email-shaped text in a host's message is
  replaced with `[address]`.
- **Idempotent.** Each step first asks `status` and sends only what is left, so
  a resume or a retry after a lost reply sends nothing twice. The host also
  accepts the same `stack` parameters again.
- **Errors.** A refusal (exit 1) is a `PermanentStepError` naming the verb and
  the host's word, with the host's sentences as detail; a usage error (2) is
  permanent; busy (3), a failed step (4) and an unknown code are retried. Values
  the request carried are withheld from any detail.
- **Inputs and transport are ports** (`TenantEntryInputs`, `EntryTransport`):
  the template, values, parameters and deploy key come from the deployment;
  none is kept.

### The database host's entry point and the hand-over (`src/dbEntryHost.ts`, `src/dbHandOver.ts`, `src/generatedSecrets.ts`)

`DbEntryHost` serves the plan's `create-database` step over the same ssh transport, to db-t1's
forced command (the `db_t1_tenant_entry` role in branchLeft/shared-infra). It sends `create-tenant-db
NAME` (the only request that program accepts) and reads the three lines it prints once
(`database=`, `user=`, `password=`). No person is in the path: the password goes from that reply to
the app host's secrets file by the controller alone.

- **Exit codes.** 0 created; 2 a refused request, permanent; 3 `exists`, permanent (and it says
  that no copy is held here: the database holds data, or the account is not one db-t1 made, which
  is the one case a person has to clear on db-t1); 4 busy and 5 failed, retried; any other code
  retried. A reply that cannot be read, and a password that cannot be stored, are retried too.
- **A password nobody holds is replaced, not hunted.** db-t1 prints a password once. When the
  controller never got it (the process died, the ssh call dropped or timed out after the account
  was made, the reply was unreadable or could not be stored), the next `create-tenant-db` for the
  slot finds db-t1's marked account with an empty database, which db-t1 re-keys: a new password,
  the account's open sessions ended, then printed. No person is on db-t1. This holds until the
  tenant's first migration puts a table in the database.
- **The hand-over.** db-t1 prints the password once, so a crash between the create and the
  `secrets` verb would lose it. `FileDatabaseHandOver` holds it for that window
  in one file per slot, `db-handover-SLOT.json`, in `dbEntry.handOverDir` (the controller's own
  state directory): mode 0600, owned by the controller's user, one link, opened without following a
  link; the directory may not be written by group or other, nor reached by other. It is written the
  moment the reply is read (a temporary file, synced, then linked in, so it never exists half
  written and is never replaced), and discarded once the app host has the secrets file in place
  (just written, or found already there). Startup refuses a directory that is not usable. A
  death between the link and the removal of the temporary file leaves the copy with a second name;
  reading removes that name when it is this slot's own temporary file (any other second link is
  still refused). A death before the link leaves a temporary file and no copy; reading links in a
  temporary file that holds one whole credential and removes every other.
- **Resume.** A `create-database` step run again finds the copy and sends nothing, so a crash
  between the create and the secrets, or before the step was recorded, completes without a second
  create.
- **The other secrets.** `GeneratedTenantEntryInputs` fills the render core's template at the
  `secrets` step: `GHOST_DB_PASSWORD` from the hand-over; the object-store keys as generated
  placeholders marked `placeholder-not-a-credential-` (the slot boots and uploads are refused until
  the storage gateway issues real keys); `GHOST_OWNER_EMAIL`, which is not a secret, from the
  secrets file's `literals` for the slot, or from the owners file when it pins none (below); every other key from the operating system's random source. Values go
  to the host on the verb's standard input and are kept nowhere. A typed value for any key the
  controller fills itself is refused, and so is a `values` section in the secrets file.
- **The owner's address comes from the approval record.** A tenant the secrets file does not pin
  needs no entry on the host. `FileOwnerAddresses` (`src/ownerAddresses.ts`) reads the optional
  `sshEntry.inputs.ownersFile`, `{ "owners": [ { "tenantId", "address" } ] }`, written from the
  recorded approval and not by a person, and `GeneratedTenantEntryInputs` takes the address of the
  step's tenant from it (the plan's step key is `TENANT/STEP`, so no plan input or digest changes).
  A literal in the secrets file wins. The file is read with the secrets file's rules (not a link,
  owned by root or the controller's user, no group or other write, no other read), in full each
  time and kept nowhere; an entry has exactly those two fields, a tenant appears once, and the
  address is one plain address (no name, list, comment or line break). An approved tenant with no
  entry stops its secrets step permanently, naming the slot and never an address. The file's
  writer is the approve call, which writes `owners.json` (see "State survives a restart"); the relay of that file into the controller's inputs directory is not here: see "Known limits".
- **No value in a log.** Nothing here writes a log line. The adapter's errors are fixed text and a
  fixed reason code; `redactSecrets` stays as the backstop. `test/unit/dbHandOver.test.ts` runs the
  whole plan with a scan of the output, the state file, the console events and every file under the
  working directory for the password and each generated value, and checks that the scan finds one
  put there on purpose.
- **Configuration.** `dbEntry` is required with `sshEntry`: `target` (the db host's account and
  address) and `handOverDir`. The key, pinned known-hosts file, hops and limits are `sshEntry`'s.

Known limits: the SSH transport and its file-based inputs are wired (see "Running it"), but
something must still write those files on the controller host, and, for a paying tenant, the
owners file's delivery to the controller's inputs directory (the provisioning API writes `owners.json`
on approval; the relay that copies it is built in shared-infra, and the `ownersFile` key that makes the
controller read it is switched on there, by the role's gate, once the pinned bundle reads the key); the edge steps need the `edgeEntry` section (below), or no program serves them; with the database source (every database customer) the controller serves `confirm-register-assignment` itself (see the database register below); only with the file source does it go to the configured `controller` program. The host needs the owner script and node installed before the `owner` verb
works; until a role does, the step is recorded failed as `program-missing`.

### The storage gateway's mint (`src/storageGatewayHost.ts`, `src/storageGatewayAdmin.ts`, `src/gatewayHandOver.ts`)

The `storage-gateway` entry point serves `mint-media-credential` and refuses every other step by name. It is configured by the `storageGateway` section, which needs `dbEntry` (its hand-over directory holds these copies too) and `sshEntry` (the app host is asked through it whether a site already has its secrets; without it the section is refused when read). Absent the section, the entry point is the configured program or a refusal, as before.

- `adminUrl`: the gateway admin interface's origin, `https://host[:port]`; no path, query or user.
- `caFile`: an absolute path to the CA (PEM) the admin certificate must chain to. A file with no certificate block in it is refused by name before any request; a damaged certificate fails the connection, and the system's own trusted roots are never used.
- `keyFile`: an absolute path to the controller's Ed25519 private key (PEM, PKCS#8), read by path at each use. Make one with `openssl genpkey -algorithm ed25519`; give its public half to the gateway as the `provisioning-controller` caller key.

Ownership, for both `caFile` and `keyFile`: each must be owned by the user the controller runs as, not by root or anyone else, even where the controller could read a root-owned file. The key must have no group or other access at all. The CA must not be writable by group or others. Anything else is refused by name.

- `uploadCeilingMib`: the ceiling every mint carries, a whole number from 1 to 128, required with no default; the controller refuses to start without it or above 128.

A mint runs in this order. If the hand-over already holds the tenant's copy, the step is done and nothing is sent. Otherwise the app host is asked, with its `status` verb, whether the site already has its secrets. If it does, the step is done and nothing is sent to the gateway: the site's secrets are written only after the mint, so the working key is already in them. If the host has no secrets for the slot, or never claimed it, any leftover copy is removed, the folder's keys are disabled, one key is minted, and its answer is held. If the host cannot be asked, or its answer cannot be read, the step fails and is tried again; nothing is sent to the gateway. The claim line of the reply must read `claimed-here=yes` or `claimed-here=no`, and a claimed slot's reply must say whether its secrets are in place with a `secrets=yes` or `secrets=no` line; a reply without either is unreadable. The gateway gives a secret in one answer only, so a run that died after the mint and before the hand-over leaves one live key after the next run: that run disables the folder first. The copy is keyed by tenant, taken from the step's key. The request carries the slot, which the question to the host needs. The slot is not part of the step's digest, so a run recorded before it was sent is still skipped.

`generatedSecrets.ts` fills `GHOST_STORAGE_GATEWAY_KEY_ID` and `GHOST_STORAGE_GATEWAY_SECRET` from that copy only. A template that names either refuses when no copy is held, and a literal for either is refused; neither is ever a random value. `delivered` discards the copy after the host confirms the secrets file.

The names of the secrets a gateway customer's template holds follow in a separate change. The section is not read until configured, so nothing here runs before then.

If the state file is lost, the run starts again from its first step, and an earlier step may stop it. If it reaches the mint, the order above applies: a copy still in the hand-over directory makes it done, and with no copy the app host is asked first, so a site that already has its secrets is done with nothing sent. Only a site the host holds no secrets for is minted.

If the copy is lost after the mint is recorded and before the secrets are written, the mint is not run again (a recorded step is skipped), and `render-host-secrets` refuses by name when the secrets template names the gateway's keys, because no copy is held for them. The run stops there, so nothing downstream goes live.

A site whose secrets file lacks the gateway's two names (a site set up before its template named them) is done by the mint too, because the app host says it has its secrets. If its stack has not been sent yet, `render-compose-file` stops by name, since the app host refuses a stack that names a secret its secrets file lacks. If its stack step is already recorded complete, nothing changes and the site keeps running as it was. The mint itself sends nothing.

### The tenant edge's entry point (`src/edgeEntryHost.ts`, `src/edgeHostnames.ts`)

`EdgeEntryHost` serves the `edge` entry point's two onboarding and departure steps over the same
ssh transport, to the edge's account, behind a closed list of two verbs. Every other step the
`edge` entry point is given (`purge-media-cache`) goes to the configured program, or to the refusal
when none is configured.

- **`publish-hostnames`**: `publish SLUG` with one JSON object on standard input. The slug is the
  slot's name (one per tenant, never reissued). The object is the subset of render-core's tenant
  descriptor that the edge reads: `version`, `kind` (`tenant`), `slug`, `siteUrl`, `appHostIp`,
  `ports` (`a`, `b`, `health`) and `hostname` (`ours`, the label under the platform zone, not gated).
- **The port is the host's.** `ports` are the app host's claim, asked for through the tenant entry
  adapter's `claimOf` when the step runs. The plan carries no port, so recording the host's
  true number cannot change a step's digest. A slot with no claim stops the step.
- **One name per tenant, under the platform zone.** A tenant with none or several names, or a name
  that is not one label under `edgeEntry.platformZone` (a connected domain), is refused before
  anything is sent. `appHostIp` is `sshEntry.target.host`, which must be a private IPv4 address.
- **A name another tenant holds is refused.** The controller records which slot holds each name it
  published (`edge-hostnames/` beside the state file, one file per name, made by linking a finished
  file into place). The record is made before the send, kept when the send fails in a way that may
  have landed, released when the edge refuses, and released on withdraw only after the edge
  confirmed it and only for the withdrawing slot. The edge's own program refuses the same, and its
  refusal is read the same way.
- **Run again, it changes nothing.** The descriptor is the same bytes each time and the edge replaces
  its file atomically; the record is not made twice.
- **The answer is read.** Exit 0 is done. Exit 1 with `refused:` on stderr, and exit 2, stop the step
  (`PermanentStepError`). Anything else (the host's own failure, a status the adapter does not know,
  a refusal with no words) is retried and is never done. The words kept are one line, with no control
  character.
- **Configuration**: `edgeEntry` (needs `sshEntry`): `target` (the edge host's account and address),
  `jumpHops` (empty for a direct host), `platformZone`, and optionally `keyFile` when the edge's
  forced command takes a different key from `sshEntry`'s. The known-hosts file, ssh config file and
  limits are `sshEntry`'s. The hops are checked with `ssh -G` at startup like the app host's.

### The slot key and the first deploy

- **The slot's deploy key pair is the controller's** (`src/slotKeys.ts`). With `sshEntry` configured,
  `register-host-keys` (`ControllerHost`) makes an ed25519 pair from the operating system's random
  source, once per slot, in `slot-keys/` beside the state file (directory 0700, files 0600, created
  exclusively, never overwritten; half a pair is refused). The public half is what the `key` verb
  sends; the private half is an unencrypted OpenSSH key that only the first deploy hands to `ssh -i`
  and that is never returned as text, planned, recorded, reported or put in an error.
- **The first deploy runs over the slot's own forced command** (`src/slotDeployHost.ts`). `first-deploy`
  runs `ssh -i SLOT_KEY deploy@TARGET` through the same hops and pinned host keys, with
  `ghcr.io/branchleft/ghost-tenant@DIGEST` as the one line on standard input and no command words:
  the host's forced command names the stack. `DIGEST` is the register's `imageDigest`
  (`sha256:` and 64 hex digits), carried into the step's inputs; a step with none is refused, and
  nothing typed at a run reaches it. The wrapper's exit 1 or 2 is permanent; anything else is retried.
  A repeated call re-pins the same digest, which the host handles as the same pin.
- **The image precondition (off by default).** Set `"requireImageBeforeDeploy": true` in the
  `sshEntry` section of the run configuration to turn it on. Then, before `first-deploy` starts
  anything, the controller runs the host's `status SLOT` with the same image line on standard input
  (`SshEntryTransport.statusWithImage`). The host's reply must carry exactly one `image=yes` line
  (`hostImageOf`), or the first deploy is refused with a `PermanentStepError` naming the image:
  `image=no` says the host does not hold it; no `image=` line says it is an older host that does not
  answer the check; anything else is unreported. An unreported image is never taken as present, and a
  failed status call is retried, not read as an answer. With the setting off (the default), nothing
  is asked and the deploy proceeds as before. Turn it on only for hosts that answer `image=`.
  `prefetchTenantImage` sends the `prefetch` verb with the image line; nothing in the plan calls it,
  so creating a site never fetches an image.
- **The offline attestation check (off by default; workspace#3133).** Set
  `"offlineAttestation": {"endpoint": "https://...", "bucket": "...", "region": "...",
"credentialsFile": "/abs/path"}` in the `sshEntry` section to turn it on. `credentialsFile` is an
  AWS-format file whose `[default]` profile holds the reader key; the controller reads nothing else
  and never logs it. Then `first-deploy` first reads the image's proof from the release-records bucket
  (`readOfflineProof`, through the read-only `AwsCliProofStore`): the index for the release, the manifest
  and bundle it lists, each checked for size and sha256, the manifest's sha256 equal to the digest.
  It then sends them in one JSON object, `{image, manifest, bundle}` with base64 parts, as the host's
  `prefetch` (`SshEntryTransport.prefetchWithProof`), which the host verifies offline and records.
  Refusals stop the plan by name before anything is deployed: `proof-missing`, `proof-ambiguous`,
  `proof-too-large` (also when the request would exceed the host's 64 KiB), `proof-digest`,
  `proof-mismatch`, `proof-index`; a host that answers `refused: WORD` stops it as
  `HostProofRefusedError`; any other failure is retried. A pass needs the host's exit 0 with both
  `prefetch=done` and the line `attestation=pass digest=sha256:HEX` for this digest; `prefetch=done`
  alone refuses the deploy. The host must run its matching switch
  (`/etc/branchleft/tenant-attestation/enabled`), or its `prefetch` reads the one-line form and
  refuses. With the section absent, nothing is read and the deploy proceeds as before.
  The index is found by listing `release-records/v1/attestations/index/` for this digest, because
  the controller's register holds no release version. The controller holds no storage key in code
  today: the read key is a deployment step not yet provided.
- **Placeholder media values** are made by `GeneratedTenantEntryInputs`, the one generator (see
  "The other secrets"). `MEDIA_PLACEHOLDER_NAMES` (in `src/plan.ts`) names the two secrets it fills
  for an `s3` media tenant, and the media step carries those names, never a value; `isPlaceholder`
  tells a stand-in from a real key by its `placeholder-not-a-credential-` mark.

### A tenant's departure (`src/planDeparture.ts`, `src/executeDeparture.ts`)

The reverse of onboarding, from one recorded approval that carries the `departure` scope and no
other (an onboarding approval cannot start it, and a departure approval cannot start an
onboarding). `planDeparture` is the dry run: it reads the approval and the tenant's own register
entry and returns the keyed, ordered steps, touching no host. `executeDeparture` runs them through
the same executor as onboarding (`src/executePlan.ts`), which refuses any approval whose scopes are
not exactly the run's own (an approval carrying all four scopes runs neither flow), so the retry, state, resume and
digest-mismatch rules are the same: a failed step stops the run and is named, and a second call skips
what is recorded complete.

The order is `DEPARTURE_STEP_IDS`: the final export first; then the hostnames, the app-host slot, the
mail records, the two storage credentials, the media and its cache; then the database; then the
backup identity, whose destruction cannot be undone, only after the media and the database are gone;
and the portal organisation last, with the residual-window record. The portal states the window; this
service only asks it to be recorded and never reports data as deleted. Only the plan and the
executor are here: the host adapters for these steps are not yet written, so no host runs a departure
step.

### The placement report (`src/placementReport.ts`)

`provisioning-controller --config FILE --report-placement` runs no step. For each tenant whose
onboarding run is recorded complete it asks the app host for its claim (the `status` verb, and no
other) and writes `placement.json` beside the state file: `{"version":1,"tenants":[{"tenantId",
"slot","port","uid"}]}`, where `port` is the first of the slot's ports. The file is written whole
by a rename, mode 0600, and not rewritten when its bytes are unchanged. A tenant the host holds no
claim for is left out; one whose host could not be asked is counted (exit 1) and the rest are
written. Nothing reads it here: a root program on the control host checks it and hands it to the
portal's recorder (`portal/apps/src/placement`), which fills a port and uid that are empty and does
nothing else. The controller holds no database login for this and cannot change the register.

### The read-only plan (`--plan`, `src/planMode.ts`)

`provisioning-controller --config FILE --plan` is the dry run over whatever source the configuration
names: the files, or the database when `source` is `database`. It loads the approvals and the
register exactly as the run would, calls the planners for each approval (`planOnboarding` for the
onboarding scopes, `planDeparture` for the departure scope, and a refusal named as
`ApprovalScopeError` for any other mix, as the executor refuses it), and prints one JSON line:
`{"source","register_rows","approvals","planned","refused"}`. `planned[i]` is the list of step ids
approval `i` would run, in order, and is empty when `refused` names that index with the error's class.
No tenant name, id, folder, path or secret is printed. It exits 0 once it has read its inputs (a
refusal is reported in the line, not as a failure), 3 for a configuration it cannot use, and 4 for
anything else.

It is read-only by construction: it never builds the host ports, never constructs the state store,
never calls an executor, and writes no file. Its test (`test/unit/planMode.test.ts`) replaces the
executors and the state store with recorders and fails if either is reached; it also checks that no
host program ran and that no state file appeared. A database source is read through the same
read-only adapters the run uses, and every statement it sends is a read.

## Part 3: the provisioning API contract and its mock

`openapi.yaml` is the contract the customer portal and the owner console are
built against: read a demo, ask for the Essentials tier or open the Professional
enquiry, list the requests waiting on the owner, approve one, read a
tenant, and hold every contact request as a ticket the owner moves through its
lifecycle. It is registered in `speckify.yaml` as `provisioning-api`. Nothing serves
it but the service in Part 4; the executor above is not wired to HTTP. The spec itself settles how a demo is named, the two
credentials, and what Approve records.

- **Generated client and server.** `src/generated/` is Speckify's output,
  committed as generated and never edited by hand. `scripts/assert-contracts-generated.py`
  fails a pull request whose tree is not what Speckify generates from the spec.
  To regenerate: `speckify build`, then
  `python3 scripts/assert-contracts-generated.py --write --contract provisioning-api .speckify/out`.
- **Importing it.** The built package exports the client and types as
  `ghost-platform-provisioning-controller/provisioning-api` and the typed
  `Handlers` interface with `createServer` as
  `ghost-platform-provisioning-controller/provisioning-api/server`. The portal
  links this package, and its image builds it.
- **The mock.** `mock/` is a hand-written, in-memory implementation of
  `Handlers`, served through the generated `createServer`, which checks every
  request and every success response against the spec. Its state is lost at exit.
  Start it from this directory, with test values of your own:

  ```sh
  pnpm install --frozen-lockfile
  pnpm run build
  MOCK_OWNER_CREDENTIAL=TEST_OWNER_CREDENTIAL \
  MOCK_TENANT_CREDENTIALS=11111111-1111-4111-8111-111111111111=TEST_TENANT_CREDENTIAL \
  pnpm run mock
  ```

  It listens on `127.0.0.1:8095` (`PORT`, `LISTEN_HOST`) and refuses to start
  without both credential variables. `MOCK_TENANT_CREDENTIALS` is a
  comma-separated list of `<tenant id>=<credential>`; each tenant starts with a
  `LIVE` demo. Presenting the tenant credential on the tenant's own paths,
  for example `GET /tenants/<tenant id>/demo` with `X-Tenant-Credential`, and the
  owner credential on `/promotion-requests` with `X-Owner-Credential`, walks the
  demo and promotion operations. `mock/smoke.py` does exactly that against a running mock.
  Approving a request finishes provisioning at once (the tenant is `live`, with
  a placeholder invoice reference and hostname); `createMock({ settleOnApprove: false })`
  holds it at `provisioning` until `store.settle` is called.

- **What the generated server does not do.** It validates the path, query and
  body before any handler runs, so a request that is both invalid and
  unauthenticated is answered 400, not 401. It does not enforce
  `additionalProperties: false`: an unknown body field is dropped, never acted
  on. Only the success response is checked against the spec on the way out.
  Speckify 0.1.1 lets `beforeHandle` refuse a request with a declared status,
  which would move the credential check ahead of validation; this repository
  still runs 0.1.0.
- **Tests.** `contract/specAgreement.test.ts` compares the spec, the generated
  route table and the mock's handlers, and sweeps every operation with the
  right, the wrong and no credential, so a renamed route or an operation the mock
  lacks fails. `test/unit/provisioningMock.test.ts` runs the journey through the
  generated client.

## Part 4: the real service

`src/service/` is the contract served for real: the generated `createServer`
over the same rules the mock has (`src/service/store.ts`, which the mock also
uses), with these differences. The mock is for tests and is not in the image;
the service is.

- **Credentials are files, read on every call.** `PROVISIONING_OWNER_CREDENTIAL_FILE`
  holds the owner console's credential. `PROVISIONING_TENANT_KEY_FILE` holds the estate
  tenant key, at least 32 bytes of lower-case hex. A tenant's credential is never stored or
  placed: it is `HMAC-SHA256(estate tenant key, tenant uuid)`, lower-case hex, worked out
  per request for the tenant on the path (`src/service/auth.ts`, `tenantCredential`). The
  portal presents the same value for its session's tenant (`PORTAL_PROVISIONING_TENANT_KEY_FILE`).
  An owner credential under 16 characters, a key under 32 bytes or not lower-case hex, a
  key equal to the owner's, or a missing or unreadable file means no credential is valid:
  every call answers 401 and the problem is logged as a code, never a value. A key the
  owner places or changes takes effect on the next call. A tenant credential on an owner
  call, the owner's on a tenant call, and a tenant's credential on another registered
  tenant's path are each 403; a value nobody issued is 401.
- **Tenants come from a register of demos** (`PROVISIONING_DEMOS_FILE`): `{"demos":
[{"tenantId", "demoId", "address", "state", "expiresAt"}]}`, written by the owner's tooling,
  never in the repository, refused if other users can write it, and looked at again
  whenever the file changes. Until a tenant is promoted its demo is what the register says;
  after, the service's own record is.
- **Or from the portal database's register** (`PROVISIONING_TENANT_SOURCE=database`, chosen by
  nothing else; unset or `file` is the register of demos above, and neither ever stands in for
  the other). The service reads `portal.tenant_register` as the database's
  `portal_provisioning_api` role, in one read-only transaction per call, and only `tenant_id`,
  `kind`, `host`, `slot` and `demo_id` (so the portal migration that adds the role and that
  column goes in first).
  Each call that carries a credential is answered from the register as it was read for that call,
  never from an earlier one: a customer added after the service started is served at its next
  call, with no restart, and one removed is refused at its next. A call with no credential reads
  nothing and is refused 401; `/healthz` reads nothing. It serves a `REAL` tenant, placed or not
  (the owner's approval is what places a new customer, and the controller refuses to plan an
  unplaced one); it refuses an id the register does not hold, a `DEMO` slot, and a tenant that has
  left (an approved departure whose place the host has cleared; while the departure runs it is
  still placed and still served). A tenant it serves that has no record yet is given one at its
  first call: tier `demo`, no hostnames, and the trial the register links it to (`demo_id`), in
  `LIVE` with no address, so a customer who signed up from a trial can ask. The trial's id is
  never made here: a tenant linked to none has no demo and cannot ask (404 `demo-not-found`). A
  record the service already holds (demo-tenant's, restored from `state.json`) is kept; only the
  trial's id of one still at tier `demo` is brought to the register's. An approval is the tenant of its request, checked against the register on
  every call. If the register cannot be read (an error, a timeout, a row not in the shape the
  table promises, a tenant twice, more than 10,000 tenants) the call is answered 503 before
  anything is looked at, nothing is recorded, and the log carries one code
  (`tenant-register-unreachable|timeout|malformed|too-many`), never a value. Settings, all by
  variable with the password by file: `PROVISIONING_REGISTER_DB_HOST`, `_NAME`, `_USER`,
  `_PASSWORD_FILE` (absolute, readable by its owner alone), `_TLS` (`off`, for a loopback host
  only, or `system`; `_TLS_CA_FILE` names an authority), `_PORT` (5432) and `_TIMEOUT_MS`
  (5000, at most 30000). `PROVISIONING_DEMOS_FILE` is not read in this mode. A password file that
  cannot be used stops the service at start; it never starts on the file instead. The login is a
  member of `portal_provisioning_api` and holds nothing wider.
- **State survives a restart.** `PROVISIONING_STATE_DIR` holds `state.json` (replaced whole by
  a rename after the new content is on disk, mode 0600, refused at start if damaged,
  linked or readable by others) and `approvals.json`, the approval ledger in the shape
  `FileApprovalLedger` reads, so the executor can be given an approval the console recorded, and
  `owners.json` (mode 0600), each approved Essentials tenant's owner address in the shape
  `FileOwnerAddresses` reads. The address is written to that file only: not to the state, the
  ledger, a response or a log line. An Essentials approval with no `signup_address` is refused
  with 400 `signup-address-required` and records nothing. A change that cannot be written down is
  undone and answered 500.
- **Tickets: every contact request, at every tier.** The state holds a `tickets` list beside
  the requests (a state file written before it existed starts with none). A ticket has a kind
  (`essentials`, `professional-enquiry` or `support`), the contact address and message the
  tenant gave (null for an Essentials request, which has no form), and a state: `new`, `open`,
  `replied` or `closed`, with every change kept in its `history`. An Essentials request or an
  enquiry made through `createPromotionRequest` records its ticket in the same change, a
  replay records none; the portal records a support ticket or a Professional enquiry with
  `createTicket` after it has sent the mail, which stays the delivery. The owner lists them
  with `listTickets` (filter by `state` and `kind`, oldest first) and moves one with
  `moveTicket`. The lifecycle is `src/service/ticketLifecycle.ts`: from `new` to `open`,
  `replied` or `closed`; from `open` to `replied` or `closed`; from `replied` to `open` or
  `closed`; from `closed` to `open`; never back to `new`, and a move to the state a ticket is
  in is refused. Any refused move is 409 `illegal-transition` and changes nothing. A tenant
  may hold 50 tickets that are not closed (409 `ticket-limit`). Approving a request does not
  move its ticket: the owner does.
- **A departure's approval and progress.** The owner console's one approval for a tenant's
  departure is `approveDeparture`: it records one approval with the scope `departure` and no
  other, writes it to `approvals.json` beside the onboarding ones (so `planDeparture` reads it),
  and is idempotent, a second call keeping the first approval. `listDepartures` returns each
  approved departure with the controller's progress events and `backup_key_destroyed_at`, null
  until the controller reports `erase-backup-identity` complete. That one report, and nothing the
  portal does, starts the residual window the console states; approving erases nothing and no
  response says it has. The store takes the controller's reports through
  `recordDepartureProgress`; the executor is not yet wired to send them (a state file written
  before departures existed starts with none).
- **Approve may carry the verified sign-up address.** The approve call takes an optional JSON
  body, `{ "signup_address": ... }`, and is valid with no body or `{}`. The generated server
  rejects an absent body for a body schema without a default, so `ApprovePromotionRequest` has
  `default: {}`; that is what keeps an older console working. The service accepts the field and
  does not yet keep it; it is in no response, state file or log line.
- **Approve is gated on the tenant's accepted documents.** For an `essentials` request that is
  still `pending`, the approve handler asks a `DocumentsGate` (`src/service/documentsGate.ts`)
  which acceptable documents (`terms`, `usage`) the tenant has not accepted at the version in
  force. Any of them refuses with 409 `documents-not-accepted` and a `pending_documents` list,
  before the store records anything: no approval, no state change, nothing in `approvals.json`.
  The owner's console shows the refusal by name on `/requests`. An already-approved request is
  not asked again, so a second Approve stays idempotent. With no document published, nothing is
  pending. The controller owns the port and has no portal-data dependency: the adapter is
  `createDocumentsGate` in the portal apps package (`src/provisioning/documentsGate.ts`), loaded
  by absolute path from `PROVISIONING_DOCUMENTS_GATE_MODULE`; it reads the portal database
  through the read-only documents reader login (`portal_documents_reader`: the published
  documents and three columns of the acceptances, and nothing else) named by
  `PROVISIONING_DATABASE_URL_FILE`. **A deployment that has
  not set either variable still starts**, and refuses every promotion by name instead: 409
  `documents-gate-not-configured`, nothing recorded, shown on the owner console's `/requests`
  like a missing acceptance (a pull of this image onto a host before its configuration lands
  must not take provisioning down). A module variable that is set and wrong (relative, not
  loadable, no `createDocumentsGate`) is a start-up error naming only the variable, and so is a
  connection file that is named and cannot be read. A gate that cannot read answers 500 and
  records nothing, so a fault never lets an unaccepted promotion through. The mock's default
  is `NO_DOCUMENTS_PENDING` (`mock/noDocumentsGate.ts`), which the smoke test loads.
- **A sign-up with no trial asks by signing up.** For a real tenant the register holds with no
  trial and no place, the service records one pending `essentials` request itself, naming the nil
  UUID as its demo, with no consent and no ticket. It cannot tell whether the sign-up has paid, so
  the owner console asks the portal database before it shows or approves the request. Its approval
  is not signed for a demo host: there is no demo to import, and the site is built new.
- **Approve starts the move and does not finish it.** The tenant is `essentials` in state
  `provisioning` and the demo is `PROMOTING` until the executor, which is not wired to this
  service, says otherwise. `invoice_ref` stays null until something raises the invoice.
- **Run it** from this directory after `pnpm run build`, with the four paths, the gate
  module (`PROVISIONING_DOCUMENTS_GATE_MODULE`) and `LISTEN_HOST` (loopback by default; the
  container sets `0.0.0.0` and publishes no port):
  `PROVISIONING_STATE_DIR=... PROVISIONING_DEMOS_FILE=... pnpm run service`. It
  answers `GET /healthz` with no credential. `contract/smoke_service.py` does this
  from files of its own, walks the journey, restarts it and checks it kept its state.
- **Seen on the real portal** (the done check of a private tracker item): sign in to the
  tenant portal as a demo tenant's admin; `/demo` shows the register's address and
  state; `/essentials` asks and shows pending; in the owner console `/requests` lists the
  request and Approve takes it off the queue; the portal's `/site` then shows `provisioning`
  and the tier; a second Approve changes nothing. The service's log shows no problem code.
- **Not here**: the host programs the executor runs, wiring the executor to an approval,
  and settling a tenant to `live`.

## The SSH transport to a tenant host

`SshEntryTransport` (`src/sshEntryTransport.ts`) is the real transport behind a host
adapter's `EntryTransport` port: `send(verb, slug, payload?)` runs one ssh client, which
runs the host's forced command `VERB SLUG` once, with the payload as one JSON object on
standard input. It is selected for the app host only when the configuration has an `sshEntry` section (below).

- **Argument vector only.** `child_process.spawn` with `shell: false`; the verb is checked
  against a closed list and the slug against the register's slot pattern before a process
  starts. `BatchMode=yes` and `StrictHostKeyChecking=yes` are fixed, the only known-hosts
  file is the pinned one, `-F` always names a file (`/dev/null` unless configured).
- **Configuration, never a request.** Key file, known-hosts file, ssh config file, the jump
  chain (the controller runs on ops1, so the hops are edge1 and edge-t) and the target account and host come from `SshEntryConfig`;
  every path and name is validated when the transport is made.
- **Bounded.** A timeout kills the client; each output stream has a byte bound that kills
  it too; the payload has one. The client inherits only `PATH`, `HOME` and `LANG`.
- **Result.** The host program's own exit code and streams are returned for the adapter to
  map (0 done, 1 refused, 2 usage, 3 busy, 4 failed). A call that never reached the program
  is thrown: `SshTransportError` (retryable: timeout, connection, signal) or
  `SshTransportRefusedError`, a `PermanentStepError` (bad request, client cannot start,
  host key not matching the pin, output over the bound). Remote text is never put in an
  error message.
- **Hops need an ssh config file.** ssh takes a hop's key and host-key settings from its
  config file, not from the command line, so a configuration with `jumpHops` and no
  `sshConfigFile` is refused (`invalid-config`), as is one with no `jumpHops` list at all.
  `hopConfigProblems(config)` asks the real client (`ssh -G`) what it applies to each hop and
  names any setting that is not strict host keys, batch mode, the pinned known-hosts file
  alone, identities only and the key; `composeHostPorts` runs it at startup and refuses to start on any problem.
- **Argument vector.** `-F CONFIG -o BatchMode=yes -o StrictHostKeyChecking=yes
-o UserKnownHostsFile=KNOWN -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes
-o ForwardAgent=no -o ClearAllForwardings=yes -o LogLevel=ERROR -o ConnectTimeout=N -T
-i KEY [-p PORT] [-J HOPS] USER@HOST VERB SLUG`; the payload is one JSON object on standard
  input. Each `send` runs exactly one client, which runs the host's forced command once.
- **Not here**: the key and known-hosts files themselves.

## Running it

`node dist/bin.js --config <file> --approval-id <id>` runs one approval to done
or to the step that stopped it. The approval id is the only per-run input.

`node dist/bin.js --config <file> --plan` prints what each approval would do and changes nothing (see
"The read-only plan" above).

- **Configuration** (`src/runConfig.ts`): absolute `stateFile`; where the approvals and the
  register are read from (`source`, below); `hosts`, a map from entry point to `{ argv, timeoutMs? }`;
  optional `sshEntry`, `retry` and `reportTimeoutMs`. A key it does not know is refused.
  `argv[0]` must be an absolute path: the program is started directly, never
  through a shell and never found on the path. With `source: database` and `sshEntry`,
  `customerStack` is required: `{ size, databaseHost, databasePort, s3Region, s3Endpoint }`, the
  facts of the customer's stack the register does not hold (`size` small, standard or large;
  `databasePort` 1 to 65535; `s3Endpoint` an `https://` address with no trailing slash; the rest
  non-empty text). Three more facts are optional and needed only by a row on `gateway` media:
  `gatewayAddress` and `mediaAddress` (`https://` origins with no path: the storage gateway, and
  the platform's own media address that Ghost writes into published posts) and `gatewayRegion`
  (the shared shard's region). A deployment that names none of them still starts. A run that names
  it with the file source, or leaves it out where it is
  required, refuses to start, so no customer is left half made.
- **Where the approvals and the register come from** (`source`): `file` (the default, and what a
  configuration that says nothing means) reads `approvalsFile` and `registerFile`, both absolute,
  as it always has. `database` reads the owner's approvals and the register from the portal
  database instead, through `DbApprovalLedger` and `DbRegisterReader` behind the same two ports
  (`src/dbReaders.ts`), and refuses a configuration that also names either file, so there is
  never a question of which the controller trusted. A `database` section then names `host`, `name`,
  `user`, `passwordFile` (absolute; refused if another user could read or write it; the secret is
  never in the configuration or the repository), `tls` (`{}` for the system's authorities, `{
"caFile": path }`, or `"off"` for a loopback host or a socket directory alone: an absolute path as `host`, which the driver reads as the directory of the server's Unix socket, and a socket has no TLS) and optionally `port` (5432). The login is
  a member of the portal database's `portal_controller` role and inherits nothing: each read is one
  read-only transaction that first drops to that role, which holds SELECT on the approvals, the
  register columns a plan takes and two columns of the connected domains, and nothing else. The
  adapter writes nothing and builds no statement from a value. An unset register fact reaches the
  plan as the value its own check refuses, so the plan names the field. The slot's name is the
  register's host and slot number joined (`app1-3`): the register holds no name for a slot. The
  entry's optional `slug` is the tenant's `tenant_name`, which the controller role may read
  (column-level `SELECT`), and is absent for a demo slot, which has none. A database that cannot be read stops the run
  before any step (`PortalDatabaseError`, with the SQLSTATE and never the database's message).
  Switching a deployment from `file` to `database` is one edit of this file; switching back is
  the reverse. With `database` and `sshEntry` the controller serves `confirm-register-assignment`
  itself (`src/confirmRegisterHost.ts`): it reads the tenant's row again and refuses, naming the
  field and never a value, when the row's slot, media bucket or media folder is not the one the
  plan was made for. The row also builds the tenant's stack and owner (see "Tenant entry inputs").
- **The stop on an empty site** (`src/trialRegister.ts`): a real customer whose register row is
  linked to a trial (`demo_id` set, `kind` `REAL`) is refused on the execute path before the first
  plan step: no host is called and no step is written to the state file. The database register
  does not read the promotion id yet (`src/dbReaders.ts` selects `demo_id`, not `promotion_id`),
  so no customer linked to a trial can run unless listed by name in `emptySiteAllowedFor`. Moving a
  trial's content is the next piece of work. The refusal is `TrialContentRefusal` (reason
  `trial-content-would-be-lost`), printed as the one JSON error line on stderr with exit status 4.
  The approval is not halted or consumed. The stop runs after the promotion's own guard, so that
  guard's refusals keep their reasons. The placement report and the plan mode do not use it.
- **`emptySiteAllowedFor`** (optional, default none): a list of customer names allowed to be
  planned as an empty site though they came from a trial. A listed name IS published as an empty
  site, with the trial's content left behind. Each name is a valid customer name (the same rule as
  `isTenantSlug`), with no duplicates, no wildcard, and at most five names. Any other value refuses
  the configuration. A name must stay in the list for as long as a run for that customer can still
  start: its onboarding run, a resume of an interrupted one, or a fresh run of the same approval.
  Once the customer's run has completed, or the customer is no longer run, the name can be removed.
  Removing a name while its run is still possible makes the next run for it refuse.
  Two facts govern when to set it:
  - (a) An older controller refuses the unknown key `emptySiteAllowedFor`, and every run ends with
    exit 3. Set the key only after this release is on the host, and remove it before going back to
    an older one.
  - (b) The stop sees only a row the database register links to a trial (`demo_id`). The file
    register (`src/fileReaders.ts`) never marks one, so a file-register run does not stop there.
- **SSH entry point** (`src/sshEntryConfig.ts`, `src/composeHostPorts.ts`): off unless the
  configuration has an `sshEntry` section, and it has no default host, key path or hop. It names
  `keyFile`, `knownHostsFile`, `jumpHops` (empty for a direct host), `target` and `inputs`, and optionally
  `sshConfigFile`, `sshProgram` and the transport's limits; every value is checked as the
  transport checks it. When present, startup asks `ssh -G` about each hop and refuses to run
  (exit 3, no step started) on any hop that is not pinned, and when the deployment supplies no
  inputs builder (`CliIo.tenantEntryInputs`; `bin.ts` supplies `FileTenantEntryInputs`). The app
  host is then the tenant entry adapter over the ssh transport; the program configured for
  `app-host` serves the steps it does not.
- **Tenant entry inputs** (`src/fileTenantEntryInputs.ts`): `sshEntry.inputs` names two
  absolute paths, with no default: `secretsFile` (`{ "template", "literals": { SLOT: { NAME:
VALUE } } }`: key names and non-secret values only; no secret is ever written there) and
  `stackFile` (`{ SLOT: { size, mail, environment, owner? } }`, where `owner` is `{ name, siteTitle,
colour? }`, read only by the owner step, and the site address it sends is the stack's own
  `environment.url`). The deploy key is not a file: the
  controller makes it (`slotKeys`). Each file is opened without following a link and refused unless it is a
  regular file under 1 MiB, owned by root or the controller's user, with no group or other
  write; the secrets file is also refused if others can read it (a group may). Each file is read
  when a verb needs it and kept never. With `source: database` (`src/registerTenantEntryInputs.ts`)
  the secrets, the deploy key and the delivery notice still come from these files, but the stack
  and the owner come from the tenant's own register row: `stack` builds it with `stackFromRow`
  from the row and the `customerStack` facts, and refuses by name when the row is missing, its
  slot is not the step's, it holds no host name or more than one, or its media is neither `s3` nor
  `gateway`. A `gateway` row also needs the three gateway facts, and its bucket must be a shared
  shard, not one named for the tenant. Mail on sends through the host's spool, signed in as the
  site's own host name, with the bulk key named as a secret; the secrets template names the row's
  own key pair (the gateway's, or the shared store's) and the bulk key when mail is on. Every
  `s3` and `gateway` row sets its folder as `tenantPrefix`, since the one bucket is shared. The
  stack's database name and user are `ghost_` and the slot with
  hyphens as underscores, the name the db host creates. The site address is `https://` and the
  row's one host name, and the owner is colour `a`, named by the row's slug. The site's title is
  the publication name the customer gave at sign-up. A register row with no publication name is
  refused by name, so no slug stands in as a title. A sign-up tied to a running trial, with no
  name of its own, holds the trial's publication name (migration 0055), so a tied row lacks one
  only if it was made before that migration or the trial's name does not have the register's shape
  (a leading hyphen, for example). Their tagline is sent when the row holds one. Neither is a plan input or in a log line. The
  stack file's `stack` and `owner` are not read then. An error names the path, the slot and the
  field, never anything the file held, and not the parser's message.
- **Trusted files** (`src/trustedFile.ts`): the configuration, the approvals
  file (`{ "approvals": [...] }`) and the register file (`{ "entries": [...] }`)
  are refused unless they are regular files, not links, owned by the user the
  controller runs as, and not writable by group or others. Whoever can write the
  approvals file can approve onboarding. Approvals and the register are read
  again on every check, so a withdrawal is seen at the next one.
- **Host programs** (`src/commandHost.ts`): each is started with the step as
  one JSON object on standard input (`key`, `id`, `idempotencyKey`, `inputs`),
  and only `PATH`, `HOME` and `LANG` from the controller's environment. Its
  output is discarded unread. Exit 0 is success, exit 3 is permanent, anything
  else, a signal or a timeout is retried. An entry point with no program fails
  its step at once and acts on nothing.
- **Result**: one JSON line on standard output; one JSON line per progress
  event on standard error. Exit status: 0 complete, 1 stopped at a step, 2 the
  approval refused the run, 3 bad arguments or configuration, 4 anything else
  (an untrusted or unreadable file, an unreadable state file, a bad retry
  policy).
- **Not here**: the host programs themselves, the console and register
  adapters, and how the command is started and kept on a host. One run per
  state file at a time is still assumed.

## The release bundle

A tag `provisioning-controller-vX.Y.Z` runs `.github/workflows/provisioning-controller-bundle.yml`,
which publishes `provisioning-controller-bundle-X.Y.Z.tgz`, its `.sha256` file and its attestation
as a release of that name. The host role (`provisioning_controller_host` in shared-infra) pins the
file's SHA-256 and unpacks it; the bundle holds `bin/provisioning-controller` (a shell launcher
that runs `lib/src/bin.js` under the `node` on the host's `PATH` and passes its arguments on),
the compiled controller under `lib/src`, and its production dependencies as real files under
`lib/node_modules`. `release/pack_bundle.py` writes it with fixed bytes (sorted members, zero
times and owners, no gzip name or time), the workflow packs twice and compares, and
`release/test_pack_bundle.py` tests the layout and the refusals
(`python3 -m unittest discover -s release -p 'test_*.py'`).

## The site rollout (off by default)

With `rollout.enabled: true`, each run moves the sites, one at a time, to the newest accepted Ghost
release, and sends a site back when it is unhealthy after its move. With no `sites` key the sites are
every paid tenant the register holds (a tier is set), in register order. A `sites` list, when written,
is the whole list in order. `holdSites` names sites never moved, from either source; a hold that is
not a slug, or that matches no site the register holds, refuses the rollout, so nothing moves. A paid
tenant with an approved departure is not selected. A paid tenant with no image digest is left out and
counted in `skipped`; the others move. A tenant that has asked for erasure is still selected unless
it is held or departing, because the controller cannot read the erasure requests. The rules the pass keeps (`src/siteRollout.ts`, `src/nextMove.ts`):

- **A move needs the offline proof of both digests.** Before a move opens, the proof of the digest
  it goes to and the proof of the digest it comes from must both be stored and confirmed by the host.
  A site that cannot be moved from is skipped with `from-unproven`, and nothing is written. Until
  both versions carry a proof, no site moves by itself. That is intended.
- **Going back needs no newer release.** An open move is read before anything about the newest
  release. A going-back uses the digest it returns to and that digest's proof, and it runs even when
  no release can be read. If it cannot be done (its proof is missing), the state is `stopped` with
  `go-back-unavailable` on every pass until it can.
- **The history decides, not the list.** One function, `releasesHeldBack` in `src/siteRollout.ts`,
  says which release is held back, from the step file alone: a `sent-back` of it; a going-back from
  it still open, listed or not; a move to it still open on a site the list does not name. The verdict
  that a release went wrong on a site is written before the proof of its going-back is checked, so a
  going-back that cannot be done still holds the release. An
  erasure does not free it: a going-back that began is a verdict on its release, whatever becomes of
  the site. A held release moves no listed site until a newer release exists (stop `release-refused`).
  Taking a site off the list holds it; it does not free its release.
- **An open move is never left unread for ever.** Every open move older than the limit that no row
  closes, waits on, or sends back stops the pass `move-too-long`, and nothing is deployed on that
  site. This covers a busy site (an unfinished step, never read) and a ready site whose proof is
  gone, so its prepare fails before its step is written and its attempts never count.
- The release key file is read through the trusted-file check, as every other file the controller
  takes orders from.
