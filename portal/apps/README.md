# Portal applications

The tenant portal and the owner console: **two separate applications**, not one
with role checks (`ghost-platform-docs/19-try-it-now-design/08-portal.html`
sections 01, 02 and 10). They share identity and storage and share no query
path.

| | Tenant portal | Owner console |
|---|---|---|
| Entry point | `src/tenant/main.ts` | `src/console/main.ts` |
| Hostname | its own (`PORTAL_PUBLIC_ORIGIN`) | its own (`CONSOLE_PUBLIC_ORIGIN`) |
| Sign-in client | the portal client only | the console client only |
| Role and organisations | `prospect` in the prospect organisation, for a customer whose own sign-up the register holds; or `tenant-admin` in an organisation the register holds a row for; asked at each sign-in | `owner`, the owner organisation alone |
| Storage | `portal-data/tenant` (`TenantDb`) | `portal-data/owner` (`OwnerDb`) |

Every visible string is an ALL_CAPS placeholder; real copy needs the owner's
authorisation. Both applications render the same empty shell (navigation, a
landing area, sign-out), and nothing else.

The console's sign-in names the owner organisation in its scope
(`urn:zitadel:iam:org:id:<ownerOrgId>`). A browser holds one session at the sign-in service
for every application, and the service uses a single open session without asking. Without
the scope, a browser already signed in on the front door is refused at the console with no
way to log in as the owner. The scope chooses which log-in is asked for; the verifier still
decides who gets in.

## How the tenant is bound

The tenant comes from the signed-in session's verified identity and from nothing
else. At sign-in the application exchanges the code (PKCE), verifies the access
token with `createTokenVerifier` (signature, issuer, its own client id, role,
organisation), then finds the tenant. There are two ways in, and the organisation the
token carries picks one (`src/tenant/admission.ts`):

- **A customer who signed up**, by the one login they made to do it: the `prospect`
  role in the prospect organisation (`prospectOrgId` in the identity outputs). All
  customers share that organisation, so the tenant is the one this person's own subject
  signed up (`TenantDb.scopeForSignup`). It works from the sign-up on, before any
  approval, and stops when the sign-up lapses or the tenant is erased. The sign-in
  service must have confirmed their address (the portal asks for the `email` scope and
  asks the service for this alone, and keeps no address in its session).
- **A user of an organisation the register names**, holding `tenant-admin` there
  (`TenantDb.scopeForOrganisation`). The prospect organisation is never looked up this
  way, even if a register row names it.

Anyone else gets no session: a person who never signed up, an organisation with no
row, or a customer while the identity outputs name no prospect organisation. The
register is asked again, for the same signed-in identity, before every page and every
form (`rebindEachRequest`), so a person who may no longer sign in loses what they have
open at their next request, with no restart. A login switched off in the sign-in service
alone is different: it stops new sign-ins, and an open session lasts until it expires
(an hour unless configured otherwise).
The resulting `TenantScope` is kept with the server-side session and is
the only thing the landing page is given: the request is not an argument, so a
URL, a form field or a header cannot name a tenant. Without a scope a tenant
query does not compile, and the database refuses an unbound one.

## Moderation settings

`/moderation` shows the mandatory floor read-only and the comment checks as one
form that posts to `/moderation/save`. The save is refused whole for a tenant
whose kind is not exactly `REAL` and for any request that names an absolute or
mandatory-floor check anywhere in a field name (`NotConfigurableError`, from
`assertConfigurable`), then for any field the page does not send. The article
checks are not saved yet and stay disabled. The kind comes from the tenant's own
register row (`TenantDb.ownKind`), supplied inside `createTenantPortal`, so
there is no option to forget. A kind that is absent or not exactly `REAL` or
`DEMO` is an error, never a default: the page answers 500 `FAILED` and renders
nothing, and the save answers 400 `REFUSED` and stores nothing. A valid `DEMO`
keeps the demo notice, no form, and a refused save.

## Publishing a document

The owner console's `/documents` screen publishes the next version of a
document: its kind (`terms`, `usage` or `subprocessors`, the kinds the data
layer holds), a title, an effective date and the text, pasted into the form.
`POST /documents/publish` calls `OwnerDb.publishDocument`; the version number
and the moment of publication are the database's, and the form names neither.
A sub-processor list takes its entries one `NAME | PURPOSE` a line and is
refused inside its notice. A pasted text is larger than the shell's 4096 byte
form, so this one action takes 512 KiB (`formLimits`); every other action keeps
the default. The action runs only for the owner's organisation holding the
owner role, and checks the organisation again itself. A published version shows
on the tenant portal's `/documents` page once its effective date has passed.
The console holds no document text: it is the owner's, pasted at run time.

## Support access

`/site-access` shows the signed-in tenant whether support access to its site
is open, closed or unknown, and the deadline while it is open. The state comes
from the tenant's own row only (`TenantDb.ownSupportAccess`); a missing,
stale or unrecognised reading is shown as unknown and never as closed. The page
carries one button, `POST /site-access/request`, which files the signed-in
tenant's request: the handler reads no form field, so no tenant id and no text
can travel with it, and it changes no reading. Once a request is filed the page
shows the latest request's status word (open, then dealt with) and no time, and
the button returns when that request is dealt with. The owner console
lists every request on its landing page on one page, open ones first and oldest
first; each open one carries a button, `POST /support-requests/dealt-with`,
that marks it dealt with. Nothing deletes a request. Nothing under
`portal/` can open or close access, and a test fails if portal source gains a
revoke, a socket into a host, a child process or an ssh client. All wording is
`ALL_CAPS` placeholder until the owner supplies it.

### The support-access collector

`src/collector/main.ts` is one run of the collector: it reads one host's
exporter text from standard input, and for each tenant the text names it calls
`OwnerDb.recordSupportAccess`. It is built into the same image as the two
applications and run inside the console container, as
`docker exec -i <console> node dist/collector/main.js`, so it holds no
credential the console does not already hold (`CONSOLE_DATABASE_URL_FILE`).

It does not fetch. A container on ops1 has no route to an app host (the
`DOCKER-USER` policy drops it), so the fetch is `portal/host/`'s native program,
which pipes each host's text to this one. The text is the five series the host
writer emits (`branchleft_support_access_state`, `_lane`, `_granted_timestamp_seconds`,
`_deadline_timestamp_seconds`, `_observed_timestamp_seconds`, each with a
`tenant` label that is the tenant's slug); anything else in it is ignored.

What it writes, and what it never does:

- A tenant is written only from series the host gave for it. The collector has
  no path that writes `closed` for a tenant, a host or a text it could not read:
  silence is how the page learns `unknown`.
- Nothing is written for a tenant whose slug is not a registered tenant name
  (`OwnerDb.listTenantSlugs`), for a reading whose host time is more than 900
  seconds (`SUPPORT_READING_FRESH_SECONDS`) before or after now, or for a tenant
  whose series contradict the contract (a second state, no host time, a lane or
  a clock on an account that is not open, a value that is not a number).
- A line that carries one of the five names but is not a sample refuses the
  whole text: nothing is written from it.
- The run log has one line per tenant (`recorded state=...` or `left out: ...`)
  and one for the run, and never a reason, a clock, a lane or an id. The exit
  status is `0` only when the text was accepted and every write was made.

### The register entry program

`src/register/registerMain.ts` is one run of the register entry program, built into the same image and run the
same way (`docker exec -i <console> node dist/register/registerMain.js`). Its input is one entry as JSON on
standard input: `tenantId`, `name`, `kind`, `identityOrgId`, `ring`, `host` and `slot`, every one required,
and no other. `identityOrgId` must be the no-sign-in mark, exactly `none:` in lower case, then a name: this
program registers only tenants that can never sign in, and refuses any other value (`None:x` included) as
`ENTRY_INVALID`. It registers the tenant and places it in one call (`OwnerDb.registerAndPlace`), as the
console's own owner role through the console's database URL file, so no credential, route or grant is added.

Why it exists: nothing else writes the register. A tenant whose entry is a file the provisioning controller
reads has no register row, and an approval for it cannot be recorded, because the approval table's foreign key
names the register row; the console then shows `APPROVALS_NOT_RECORDED` until the row exists, and heals
itself within a minute after.

- One transaction, one lock. The row and its placement are written together, under the placement advisory
  lock (`PLACEMENT_LOCK_KEY`, defined in `portal/data/src/estatePlacement.ts`), the same key the owner's
  approval takes before it allocates a host and slot, so an allocation and a registration cannot both take a
  host's last place. A run that stops part way leaves no row, so no other writer can see the tenant
  registered and unplaced; and two entries for one tenant that arrive together are ordered, the second is
  refused (`PLACEMENT_DIFFERS`) and the first stays.
- Safe to repeat. A tenant already registered exactly as the entry says and placed there is left alone and
  nothing is written. The placement is only ever written where none is recorded.
- A host at the estate's per-host limit (`perHostLimit` in the console's placement file
  `CONSOLE_PLACEMENT_FILE`, when the console has one) turns the entry away with `PLACEMENT_FULL` and leaves no
  row; with no placement file no limit applies.
- It never edits the register. An entry that differs from the row (another name, kind, identity
  organisation, host, slot or ring) is refused and nothing is changed, so it cannot move a running tenant.
  A name, an identity organisation, or a host and slot another tenant holds is refused the same way. A tenant that has left (its departure is recorded, or it once held a host and holds none) is not placed again: `TENANT_LEFT`.
- One line goes to standard error and is one of `register: created`, `placed` or `unchanged`, or `register:
  refused CODE` (`ENTRY_INVALID`, `ENTRY_DIFFERS`, `NAME_TAKEN`, `ORGANISATION_TAKEN`, `PLACEMENT_DIFFERS`,
  `PLACEMENT_TAKEN`, `PLACEMENT_FULL`, `TENANT_LEFT`), or `register: failed NAME` for anything else. It never carries the entry's values. The
  exit status is `0` only when the register holds the entry.
- It sets no tier, port or uid. A port and uid are the host's claim; the health collector leaves a tenant out
  until one is recorded.

### The health collector

`src/collector/healthMain.ts` is one run of the health collector, built into the
same image and run the same way
(`docker exec -i <console> node dist/collector/healthMain.js`). Its input is the
report of `portal/host/branchleft-health-collect.py`, the native program that
asks each tenant colour's health check (a container on ops1 has no route to a
host): for each tenant, whether each colour is `serving` or `not-serving`, or
`null` where one could not be asked. (A report may instead carry each colour's
drain-sidecar `/metrics` text under `scrapes`, which `OwnerDb.recordReading`
reads for its version and match; the program does not send that today, because no
tenant host exposes each colour's `/metrics` to ops1.)

The tenants it reads are the portal's own record, not a list anyone keeps. Before
the checks, the same program runs `docker exec <console> node
dist/collector/healthTargetsMain.js` (`src/collector/healthTargetsMain.ts`), which
prints one line of JSON naming each real tenant that has a name, a host and a
claimed port in the register (`OwnerDb.listPlacedTenants`): the name, the host
and `app_host_port`, and nothing else. It reads with the console's own database
URL file, like the collector's write, so no credential, route or port is added.
The program turns host and port into the colour checks it asks (see
`portal/host/branchleft-health-collect.md`), so a tenant the portal places is read
on the next run with no step, and one it stops placing is not read. For each
tenant that is registered under the report's slug the collector calls
`OwnerDb.recordColours` for a report of colour states (healthy with no version
for exactly one serving colour with both asked, otherwise unknown), or
`OwnerDb.recordReading` for scrape texts, which keeps only the undrained colour's
version and match.

What it writes, and what it never does:

- When any colour of a tenant is `null` (or, for scrape texts, has no drain
  flag), the reading written is `unknown` with no scrape at all. The colour that did answer
  is not used alone, and the last reading is replaced, so a stopped sidecar or a
  host that is down cannot keep showing the last good reading as healthy.
- A tenant the report does not name is not written; one that is not registered
  is left out and logged.
- A report that is not exactly the contract (not JSON, an extra key, a slug that
  is not a slug, a slug twice, no colours or more than two, a colour longer than
  16 KiB) is refused whole: nothing is written from it.
- The run log has one line per tenant and one for the run, and never a scrape, a
  version or an id. The exit status is `0` only when the report was accepted and
  every write was made.

## Recording a finished run's placement

`src/placement/recordMain.ts` is one run of the placement recorder, built into the same image and run
the same way (`docker exec -i <console> node dist/placement/recordMain.js`). Its input is the
provisioning controller's placement report on standard input, handed over by a root program on the
control host (`portal/host/branchleft-placement-record.py`) that has already judged the file's owner,
type, mode, link count and size. It records each entry with `OwnerDb.recordClaim` and nothing else:
the port and uid an app host claimed for a tenant, only where the register has none, only for a tenant
the register already places on that slot. It has no other write.

- The report is data from another machine. It is cut off at 64 KiB before it is parsed, and must be
  exactly `{"version":1,"tenants":[{"tenantId","slot","port","uid"}]}`: an extra or missing field, a
  duplicate tenant, a port that is not the first of a block from 40000, a uid outside 30000 to 30999 or
  a name that is not a plain name refuses the whole report, and nothing is written. No field is used as
  a path, a command or an address.
- A tenant the register does not hold yet is skipped, not refused (`skipped TENANT_UNKNOWN: not in the
  register yet`, exit 0): the units run before the first tenant's row exists, and a run that finds it
  later records it. Nothing else is skipped.
- A claim the register refuses (a different value is already recorded, the slot is not the tenant's, the
  tenant is not placed) is counted and the next is tried; a failure of the register stops the run and
  the next run records what is left. A run that refused anything exits 1, so the unit fails where a
  person sees it.
- The run log has one line per entry (`recorded`, `unchanged` or `refused CODE`) and one for the run,
  never an id, a slot name or a number.

## Erasing a whole site

`/erasure` is the tenant's own request to erase its whole site, and it is not a
member's data request: a member's request goes to the tenant, who is the
controller, and is actioned in Ghost, never here. The page says so beside the
one button. That button opens `/erasure/confirm` and records nothing: the second
page says that the person will no longer be able to sign in, and carries the
button that records. `POST /erasure/request` files the signed-in tenant's request: the
handler reads no form field, so no tenant id and no text can travel with it,
and it destroys nothing. Nothing under `portal/` can reach a host, so the key
is destroyed where it lives, on the control host, by
`infra/provisioning/scripts/erase_tenant_backup_identity.py`, run as root.

The page says one of three things, from the tenant's own row and nothing else
(`TenantDb.ownErasure`):

- no request: the button;
- a request, key not recorded as destroyed: that it was requested and that
  **nothing has been erased**, with no residual window and no word for the data
  being gone or deleted, however long it waits;
- a request whose key is recorded as destroyed: the time the key was recorded
  destroyed, the residual window of **around 46 days** counted from that
  moment, that it has **no upper bound**, and why (the pruner never deletes the
  anchor dump, however old, so a run of failed nightly dumps stretches it). It
  prints no date on which the data is gone, because no such date is known.

A row that says it is destroyed without carrying the moment, and a status the
page does not know, are shown as requested.

### The erasure recorder

`src/erasure/main.ts` is one run of the recorder: it reads the erase command's
output (its standard output and standard error together) from standard input,
and records the key as destroyed for the one tenant that output proves. It is
built into the same image and run inside the console container, as
`docker exec -i <console> node dist/erasure/main.js`, so it holds no credential
the console does not already hold (`CONSOLE_DATABASE_URL_FILE`). The container
has no route to a host, so the host pipes the command's output in; that step is
the departure flow's, not a hand step.

It records only when all of these hold, and otherwise records nothing and exits
1:

- the text holds the command's full green proof line, word for word, for
  exactly one tenant (`proof green: ... hold no copy`). The command's other
  success line, `no copy of its backup identity was present; nothing to
  erase`, is not a proof: a tenant that was never enrolled gets it too;
- the text holds no `ALERT` line, which the command prints for a red proof;
- the slug is a registered tenant name;
- that tenant's request is still waiting. A tenant that never asked cannot be
  recorded as erased, and a second run changes nothing, so the first recorded
  moment stands (`OwnerDb.recordKeyDestroyed`).

The run log has one line: the slug and the outcome, never any of the text. A
test reads the command's own source to hold the proof text to it, so a reworded
command stops the recorder recording rather than recording on a line it no
longer means. The owner console lists every erasure request, waiting ones first,
with the recorded moment; it carries no button for it. Above the list it says how
many erasures are still to be carried out and since when (`OwnerDb.erasuresWaiting`):
the requests still waiting, and what is owed to customers who were never approved,
whose sign-up is already gone (`portal/data/README.md`, "Expiry"). The count reads the
records themselves, so an expiry run that was skipped or failed cannot hide one.

`docker exec <console> node dist/erasure/waitingMain.js` prints the same two numbers for
the control host's monitoring, as one line of JSON: `waiting`, and `oldest_requested_at`
in seconds, which is left out when nothing waits. A failed read prints no line and
exits 1.

All wording is `ALL_CAPS` placeholder until the owner supplies it.

## Support tickets

A signed-in tenant admin can raise a support ticket from the tenant portal. It
is a form wrapped round one plain-text email, and its value is the context the
portal adds without the tenant typing it. The tenant types two things: a free-text
message and a contact address (the one exception to "nothing the portal already
knew": the session carries no email, so the portal cannot supply it).

The portal does not choose a transport. `createTenantPortal` takes an optional
`support: { mailer, recipient, sender }`: `mailer` is a `SupportMailer`
(`send(message)`, in `src/tenant/supportMailer.ts`), and `recipient` and `sender`
are injected addresses, never literals in source. Without it there is no
`/support*` page or action (all answer 404), no navigation item and no link: the
portal is as it was. An injected address that is empty or holds a line break or NUL
stops the portal being built.

`src/tenant/main.ts` builds `support` from the variables below
(`loadSupportSettings`, `src/tenant/supportConfig.ts`) and sends over
authenticated SMTP (`createSmtpSupportMailer`, `src/tenant/supportSmtpMailer.ts`).
Anything missing or invalid turns support off, not the portal: it starts, every
`/support*` path answers 404 and one stderr line names the variables at fault,
never a value.

```text
PORTAL_SUPPORT_SMTP_HOST            the mail server's DNS name, never an IP
PORTAL_SUPPORT_SMTP_PORT            default 587
PORTAL_SUPPORT_SMTP_SECURITY        STARTTLS (default) or IMPLICIT
PORTAL_SUPPORT_SMTP_USER            the login: an address
PORTAL_SUPPORT_SMTP_PASSWORD_FILE   a file holding the login's secret
PORTAL_SUPPORT_SENDER               the From address
PORTAL_SUPPORT_RECIPIENT            where tickets go
```

`PORTAL_SUPPORT_SENDER` and `PORTAL_SUPPORT_SMTP_USER` must be the same address:
the mail server accepts a sender only from the account that logged in, so when they
differ support stays off. STARTTLS logs in only after the upgrade and never falls
back to cleartext; the server's certificate is always verified, and the
certificate must name the host in `PORTAL_SUPPORT_SMTP_HOST`. A failed send
reaches the shell as `SupportTicketError('SEND_FAILED')`, and
stderr gets one line with a short code from a closed set (`CONNECT_FAILED`,
`TLS_FAILED`, `AUTH_FAILED`, `REJECTED`, `TIMEOUT`, `SEND_FAILED`) and nothing the
tenant or the server said.

What the email carries, as `NAME: value` lines in this order, from the closed
list `CONTEXT_FIELDS` in `src/tenant/supportContext.ts`: `TENANT_ID`,
`SITE_HEALTH`, `GHOST_VERSION`, `VERSION_CHECK`, `MISMATCH_SINCE`,
`OBSERVED_AT`, `SITE_HOST`, `LAST_DEPLOY`, `SCREEN`; then a `----- MESSAGE -----`
line and the tenant's message. Every line is always present. A value the portal
does not hold is the marker `NOT_AVAILABLE`, never an omitted or empty line. A
reading that records no run of mismatching readings shows `MISMATCH_SINCE:
NO_MISMATCH`; no reading at all makes every health-derived line `NOT_AVAILABLE`.
`SITE_HOST` and `LAST_DEPLOY` are always `NOT_AVAILABLE`: the portal's
tenant data holds neither a site hostname nor a deploy record.

The email is built on the server at submit time. The tenant identifier, health
and version come from a fresh `ownRegistration(scope)` and `ownHealth(scope)`
read bound to the session's `TenantScope`; the action reads only the `contact`
and `message` fields, so a field, query, header or cookie that names a tenant,
a version or a screen changes nothing. The subject is `SUPPORT_TICKET` and the
tenant identifier. The message sits after the delimiter, so one that imitates a
context line cannot be mistaken for context.

The screen is one of `HOME`, `DOCUMENTS`, `MODERATION` or `SUPPORT`, from a fixed
table in `src/tenant/supportScreens.ts`; a path outside it records
`UNKNOWN_SCREEN`. The shell renders a page without the request and its
navigation is the same everywhere, so each screen carries its screen in the
path: `/support/home`, `/support/documents` and `/support/moderation` are linked
from the landing, documents and moderation screens, `/support` from the
navigation, and each form posts to its own send path (for example
`/support/home/send`). The action for a send path knows its screen from the
table; nothing about it is read from the request.

Header injection is closed: the contact address is refused if it holds a line break
(CR, LF, U+0085, U+2028 or U+2029) or a NUL (checked before trimming) or is not one plausible address (one `@`, no
whitespace, comma, semicolon, angle bracket, quote or backslash, at most 254
characters), and every header value (to, from, reply-to, subject) is checked
again before the mailer is called. The message is trimmed, refused when empty,
and bounded at 1000 characters. Each refusal is a `SupportTicketError` with a
fixed message that never holds what was posted, which the shell turns into its
plain `REFUSED`; the shell logs the error name only. A rejected read of the
register row or the health reading is one too (`READ_FAILED`): nothing is sent. Nothing is echoed back.

Once the mail has gone, the ticket is also held for the owner: with the
provisioning API configured (see "Ask for Essentials" below) the portal calls its
`createTicket` with the bound tenant, the contact and the message, and the owner
console lists it as a ticket in state `new`. The email stays the delivery. A ticket
the API does not take (no credential issued for the tenant, the API down, refused,
or the tenant at its limit of open tickets) never fails the request: the tenant
still lands on the sent page, and stderr gets one `portal.error` line with the
step and the error name `TicketRecordError`, and nothing the tenant wrote. Without
the provisioning settings nothing is held, as before. A refused or unsent ticket
is never held.

Abuse is bounded by a per-tenant fixed window held in memory and driven by the
portal's clock: five tickets an hour (`MAX_TICKETS_PER_WINDOW`,
`WINDOW_SECONDS`). The next ticket redirects to `/support/limited`. A restart
forgets the counts. Origin and session checks are the shell's: a foreign origin
is a 403 and no session is a redirect to sign-in, and neither sends anything.

## See my demo

A signed-in tenant admin can see its demo's address, its state and when it
expires at `/demo`, with a `NAV_DEMO` entry beside the others. The screen holds
no demo data of its own and does no lifecycle logic: it asks the provisioning
API for the bound tenant's demo, through the generated client
(`ghost-platform-provisioning-controller/provisioning-api`, `getDemo`), and shows
what the API answers. The API's contract is
`services/provisioning-controller/openapi.yaml`; the screen never calls it by
hand and never imports the contract's mock (the tests do).

The demo is named from the bound `TenantScope` and nothing else: the page
function is given the scope, not the request, so a path, query, form field,
header or cookie cannot name another tenant's demo. The credential presented is
the one worked out for that tenant from the estate key (the API derives the same value and
refuses it on any other tenant's path), computed from the scope's tenant id. No per-tenant
credential is stored or read from a file.

```text
PORTAL_PROVISIONING_URL            the provisioning API's base URL (https; http only for loopback or a bare service name such as `provisioning`)
PORTAL_PROVISIONING_TENANT_KEY_FILE  a file holding the estate tenant key (32 bytes, lower-case hex); the tenant's credential is HMAC-SHA256(key, tenant uuid), worked out per request
```

`createTenantPortal` takes them as the optional `provisioning` option
(`{ baseUrl, credentialFor }`), so tests point it at the mock. **Without
`PORTAL_PROVISIONING_URL` there is no `/demo` (404) and no navigation entry.**
When the URL is set, the key file must be named; it is read on each use, so a key that
is missing or malformed gives no credential (the screens stay absent or answer as the
API refuses) and the key is never logged.

Each state in the contract's `DemoState` has its own placeholder
(`DEMO_STATE_LIVE`, `DEMO_STATE_EXPIRING` and so on, one per state in
`portal/data/src/demoStates.ts`); a state the screen does not know renders
`DEMO_STATE_UNKNOWN`, never a blank page. An address or expiry the API has not
set yet renders `None yet` or `No end date`; a tenant the API says has
no demo renders `NO_DEMO_FOUND`. When the API is unreachable, refuses the call,
redirects, times out (5 seconds) or answers something that is not a demo, the
page answers 500 `FAILED` and logs one line with the step and the error name
(`DemoReadError`) and nothing the API or the network said. The read never
follows a redirect, so the credential goes to the configured host alone.

## Why two applications

A token issued to one application is refused by the other, by client id, by
role and by organisation. `test/units.test.ts` fails if anything under
`src/tenant` imports the owner entry point, the migrator or the console, if
`src/console` imports the tenant entry point or the portal, or if the shared
`src/shell` imports either storage entry point.

## Ask for Essentials, and the Professional enquiry

Two pages, each for one sort of tenant, read fresh from the register row.
`/essentials` is for the customer who signed up from a trial: signing up makes
them a `REAL` tenant whose row names that trial (`TenantDb.ownTrial`), and the
owner's Approve promotes it. `/professional` is for a **demo** tenant
(`TenantDb.ownKind` is `DEMO`). Anyone who is not the alpha owner, on `/essentials`,
reads the owner's refusal sentence where the form would be (the trial is not read
for them). Any other tenant, on `/essentials` a customer with no trial among them,
reads "This page is for trial sites." where the form would be, and a post is refused (`REFUSED`, the error name
`PromotionError` logged, nothing sent or recorded).

**`/essentials`** is one button and no field. It posts to `/essentials/request`,
which asks the provisioning API to record one `essentials` promotion request for
the tenant bound at sign-in, through the generated client
(`ghost-platform-provisioning-controller/provisioning-api`, `createPromotionRequest`).
The tenant comes from the `TenantScope` and from nothing the request carries: a
query, a form field or a header that names another tenant is ignored. The answer
decides where the tenant lands:

| The API answers | Landing | Heading |
|---|---|---|
| 201, a pending `essentials` request for this tenant | `/essentials/sent` | "Your request." |
| 409 `request-already-open` (the other tier is open) | `/essentials/open-request` | "You already have a request open." |
| 409 `demo-not-promotable`, or 404 | `/essentials/unavailable` | "Essentials isn't available for this site right now." |
| 400, 401, 403, a server error, no answer, or anything the contract does not allow | the shell's 400 `REFUSED` | none; `PromotionError` is logged |

A second submit while the first is pending is the contract's replay (the same
201, the existing request, nothing new), so it lands on the same pending page and
creates nothing. The screen holds no state of its own. Without
`provisioning: { baseUrl, credentialFor }` (the tenant credential, injected, never in source) the page, the action and the navigation entry
`NAV_ESSENTIALS` are absent and answer 404. The call waits 5000 ms at most.

**`/professional`** is a contact address and a message. It posts to
`/professional/send`, which sends one plain-text email through the support mail
path: the same `SupportMailer`, the same `validateContact` and `validateMessage`
(so the same refusals, 1000 characters at most) and a `SupportLimiter` of its own
with the same ceiling (five an hour per tenant, then `/professional/limited`).
The subject is `PROFESSIONAL_ENQUIRY <tenant id>` and the body is `TENANT_ID` and
`SCREEN: PROFESSIONAL` lines, the delimiter and the message. The tenant id is
the session's; no tenant name is asked for or sent. The email is the enquiry, so
an open Essentials request never blocks it. After the email is sent, the action
records one row for the bound tenant (`TenantDb.recordProfessionalEnquiry`,
`portal.professional_enquiry`), which is the count the owner console shows as
`PROFESSIONAL_ENQUIRIES`, and, through the provisioning API, holds the enquiry
as a `professional-enquiry` ticket for the owner with the same best-effort rule
as a support ticket (it is not a promotion request and is never queued for
approval). The Essentials request is held as an `essentials` ticket by the API
itself, in the same change as its promotion request. A limited or refused
enquiry records nothing. A failed count does not fail the send, because the
tenant would then submit again and send a second email: the sent page is shown
and one line `professional_enquiry_not_counted` names the error only, so the
count can run one short of the emails when the database is down. Without the
`support` settings the page, the action and `NAV_PROFESSIONAL` are absent (404),
as for support.

The code is `src/tenant/promotionRoutes.ts` (assembly), `essentialsRoutes.ts`,
`professionalRoutes.ts`, `ticketRecorder.ts` (holds a support ticket or an enquiry
through the generated client), `provisioningSettings.ts` and `promotionPages.ts`. Tests: `test/tenantEssentials.test.ts`,
`test/tenantProfessional.test.ts`, `test/tenantTickets.test.ts`,
`test/ticketRecorder.test.ts`, `test/provisioningSettings.test.ts` and
`test/promotionSabotage.test.ts`. They run against the in-memory mock served
through the generated `createServer` (built from `services/provisioning-controller`,
imported by tests only), never a hand-rolled fetch.

## Asking for an account

`FRONTDOOR_AUDIENCE` sets who may reach the front door at all. Unset or `listed`:
every route, `/account` included, answers a bare 404 unless the caller is signed in
with a verified address that `FRONTDOOR_ACCOUNTS` accepts. `/healthz`, the
sign-in start and return paths, sign-out, and the shell's stylesheet and fonts
always answer. `public` serves the front door to anybody, as before. Any other value stops the process at start. The gate is
`createRouter`'s `admits` option, set in `src/frontdoor/main.ts`; its test is
`test/frontdoorAudienceRoutes.test.ts`, and `test/frontdoorAudienceSabotage.test.ts`
removes the gate to show that test goes red.

`/account` on the front door is for someone who is not signed in. It stores a
request (`portal.account_request`) and makes no account: the front door holds no
key to the sign-in service's management side. Whose request is stored is set by
`FRONTDOOR_ACCOUNTS`:

| Value             | Stored                                                                             |
| ----------------- | ---------------------------------------------------------------------------------- |
| not set, or empty | nobody's                                                                           |
| `listed`          | exactly the addresses in `FRONTDOOR_ACCOUNT_LIST_FILE`, one on each line           |
| `everyone`        | anybody's                                                                          |

Any other value stops the process at start. An address that is not accepted is
never stored, logged or sent to the database. Every well-formed request gets the
same page, no sooner than one second after it was sent, so the page tells nobody
who is on the list or who already has an account.

## Trial mail to a real prospect

The lifecycle worker mails a trial site's passphrase to a real prospect address
only when these are set. With none of them set the worker behaves as before, and
a real address is refused.

| Variable                           | Needed                          | Value                                                                                   |
| ---------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| `LIFECYCLE_ARRIVAL_ACCOUNTS`       | optional                        | not set or empty: nobody; `listed`: the addresses in the file below; `everyone`: anybody |
| `LIFECYCLE_ARRIVAL_ACCOUNT_LIST_FILE` | only for `listed`            | an absolute path to a file of addresses, one on each line, read once at start           |
| `LIFECYCLE_TRIAL_PAGE_URL`         | when the first is set           | an https address with no user name, password, query or fragment                         |

A wrong or missing value stops the worker at start, and the error names the
variable, never its value or the file path. The mail goes to the prospect's
address alone; the owner still gets their own separate copy, with the
passphrase. Addresses that are never mailed a
trial site: any address on `.invalid` (held in the test sink), and any address
the setting does not accept.

## Running

Each application reads its own variables; secrets are read from files.

```text
PORTAL_ISSUER_URL, PORTAL_PUBLIC_ORIGIN, PORTAL_OUTPUTS_FILE, PORTAL_DATABASE_URL_FILE
CONSOLE_ISSUER_URL, CONSOLE_PUBLIC_ORIGIN, CONSOLE_OUTPUTS_FILE, CONSOLE_DATABASE_URL_FILE
PORTAL_TRUSTED_PROXIES, CONSOLE_TRUSTED_PROXIES   optional: switch on the sign-in limit (below)
CONSOLE_PROVISIONING_URL, CONSOLE_PROVISIONING_CREDENTIAL_FILE   optional together: the request queue (below)
CONSOLE_PLACEMENT_FILE   optional: the estate's placement settings; an approval then also places a new tenant (below)
PORTAL_ALLOW_PLACEHOLDER_COPY   optional, 1 or 0: a ring under inspection may show unfilled copy (see "Why FirstPromoter and Transistor are off")
FRONTDOOR_AUDIENCE   optional: `listed` (the default, also when unset) or `public`; see below
```

`*_OUTPUTS_FILE` is the identity reconciler's `outputs.json`, read at start: the client
and project ids, the console's owner organisation, and the prospect organisation that
lets a customer who signed up into the portal (absent, they are refused). Which tenants
may sign in is asked of the register at each sign-in, so a tenant added later needs no
restart. `*_DATABASE_URL_FILE` holds the connection URL of a login that is a
member of `portal_tenant` alone (portal) or `portal_owner` alone (console).
The URL may omit the password (`postgres://LOGIN@HOST:PORT/portal`): the `pg`
driver then reads `PGPASSWORD` from the process environment, so the password
need not appear in the URL file. Plain HTTP is accepted only for a loopback origin or a bare service name with no dot (the compose network's name for the provisioning service).

A pending sign-in rides in a cookie sealed under a key drawn at start, so a restart drops every pending sign-in and several instances cannot accept each other's cookie.

Both applications build their database pool in `src/shell/pool.ts`
(`createPortalPool`), and nowhere else. It bounds every wait: 5000 ms to connect
or to wait for a free client, and a server-side `statement_timeout` and
`idle_in_transaction_session_timeout` of 10000 ms each. `query_timeout` is not
used: it rejects without cancelling the statement, and the client then fails on
reuse. A server that ends a session makes its client emit `error`, and an
unhandled one would end the process and sign everyone out, so each client is
given an `error` listener as it connects (the pool's own listener does not hear
a checked-out client). The line is `portal.error` with step `pool`, the error
name and the SQLSTATE, never the message.

Sessions live in this process's memory, so a restart signs everyone out and
there is one instance per application. Build the data layer and the identity
verifier first (`pnpm install --frozen-lockfile && pnpm run build` in `portal/data` and
`services/identity`, `services/request-guard` and `services/provisioning-controller`): this package imports their
built output.

## See the Essentials site

`/site` shows a promoted tenant its site: the state (`provisioning` or `live`),
the tier, the invoice reference (a manual invoice at launch, shown as text and
nothing else about billing) and every hostname the provisioning API returns. It
reads `GET /tenants/{tenant}` through the generated client
(`ghost-platform-provisioning-controller/provisioning-api`), never a hand-written
request. The tenant is the bound scope's (`scope.tenantId`): the shell gives a
page its session value and never the request, so a query string, a form field or
a path segment cannot name another tenant, and the credential presented is the
one issued for the bound tenant alone (the contract issues one per tenant, so
the portal holds one per tenant). An answer that names a different tenant is
discarded. Hostnames and the invoice reference are escaped with `escapeHtml`; the
page reads nothing from `portal.connected_domain`.

- A tenant that is still a demo (the API answers tier `demo`) sees
  `SITE_NOT_PROMOTED` with a link to the Essentials request at `/essentials`.
- No credential for the tenant, a refusal, an unknown tenant, an unreachable API
  or a read that throws all show `SITE_UNAVAILABLE` with status 200. The API's
  body, its address and the credential are never shown. A read that throws is
  logged as `portal.error` with step `handler` and the error name only.
- The custom-domain screen has a place on the page: `createSiteRoutes` takes a
  `customDomainPath`, and with it the page links there (`data-slot="custom-domain"`).
  Without it nothing is rendered, so no link is made up for a route that is not
  there. The form itself is not part of this page.

The page uses the portal's one `provisioning` option, loaded from
`PORTAL_PROVISIONING_URL` and `PORTAL_PROVISIONING_TENANT_KEY_FILE` (see
"See my demo" above). Without them the portal has no `/site` (404) and no
navigation entry.

`test/tenantSite.test.ts` runs the page against the provisioning-controller's
in-memory mock, served through its generated server, with the tenant approved
through the same client. `test/tenantSiteSabotage.test.ts` breaks the page so it
takes the tenant from the query string and shows the isolation check fail.

### Why FirstPromoter and Transistor are off

A tenant served with its own-origin widgets has FirstPromoter and Transistor
switched off and locked in Ghost Admin. The tenant reads why in two places, both
from `src/tenant/thirdPartyOff.ts`:

- **The block** on `/site` (`data-slot="third-party-off"`): a heading, a body and,
  once there is a route, a link to ask for one of the two back.
- **The line** on `/essentials` (`data-slot="third-party-off-onboarding"`), the
  step where a demo tenant learns what the site includes.

The prose is the owner's. The five values in `THIRD_PARTY_OFF_COPY` are the slots
`THIRD_PARTY_OFF_HEADING`, `THIRD_PARTY_OFF_BODY`, `THIRD_PARTY_OFF_LINK_LABEL`,
`THIRD_PARTY_OFF_ONBOARDING_LINE` and `THIRD_PARTY_OFF_REQUEST_ROUTE`; the owner
replaces them there and nowhere else. The request route is empty until the owner
says how a tenant asks: a path of this portal, an `https:` address or a `mailto:`
address, and while it is empty the block has no link.

**An unfilled placeholder is never shown to a tenant.** A value that is empty or
made only of capitals, digits, underscores and spaces is unfilled. The block is
left out unless its heading and body are filled (and its link label too, once there
is a route; a route that is set but is not a route also leaves it out). The line
is left out unless it is filled. Both checks are in `createThirdPartyOff`, the one
place the slots become markup, so no screen can show a slot by forgetting one. The
screen around the block is unchanged. At start the process writes one stderr line,
`portal.copy_withheld`, naming each withheld slot and no value.

The front door applies the same variable (`PORTAL_ALLOW_PLACEHOLDER_COPY`, on the front
door's process). Every page is checked as it leaves: one with an unfilled slot is refused
(404, or 401 for a signed-out caller on a form), `/healthz` still answers 200, and the first
refusal logs `frontdoor.copy_withheld` once with the slot names and no value.

A ring under inspection can ask to see the placeholders: `PORTAL_ALLOW_PLACEHOLDER_COPY=1`
(`0` or unset is off; any other value stops the process). Set it only where nobody
who is paying signs in. The browser journey sets it, so its screenshots of
`ask-for-essentials` and `essentials-site` show the slots; its control run leaves
it out and shows that neither appears.

`test/thirdPartyOff.test.ts` covers the guard, the two screens with and without
the allowance, and filled copy. `test/thirdPartyOffSabotage.test.ts` removes each
guard in turn and shows the placeholder reach a tenant.

## Limiting requests on the front door

In one day (24 hours from the first one counted), by `src/frontdoor/requestLimit.ts`:

| Counted by                         | Requests for an account | Sign-ups        |
| ---------------------------------- | ----------------------- | --------------- |
| the inbox asked for                | 3, then stored no more  | not counted     |
| the visitor's place (/64 or IPv4)  | 20, then `429`          | 10, then `429`  |
| their IPv6 /48                     | 200, then `429`         | 15, then `429`  |
| the email domain they signed in by | not counted             | 10, then `429`  |

- **An inbox past its limit gets the same page as any other**, so the page still tells
  nobody anything. A `+` part, and the dots in a Gmail name, do not make a new inbox.
- **A request for an account is not counted by email domain**, because anybody can type any
  address: a few made-up ones would shut a whole newsroom out.
- **A sign-up counts by domain because its address is confirmed.** Sub-domains count with
  the domain they belong to. At a shared mail service (a list in the file) each inbox
  counts on its own, `+` parts included in it.
- **No one place, /48 or domain can take the 500 places.** A sign-up nobody approves waits
  30 days, so the largest sign-up limit, 15 a day, holds 465 at most. A test reads both
  numbers from the migrations and fails if a limit outgrows them.
- **What this does not stop:** somebody with many places and a different inbox or domain
  for each few sign-ups. Only a warning before the places run out shows that.
- **A sign-up that took no place is given back**, so somebody can try names. So is an address's
  try when its request could not be stored, because no link will come of it.
- **The `429` page here is not the sign-in's.** That one says to wait a few minutes; this one
  says 24 hours, the longest wait there can be. The `retry-after` header has the seconds left.

`FRONTDOOR_TRIAL_MAIL_TRUST` is optional: the mail trust a new trial gets, `trusted` or
`untrusted`. Unset, it is `trusted`, or `untrusted` while `FRONTDOOR_ACCOUNTS=everyone` or
`FRONTDOOR_AUDIENCE=public`. `trusted` with either of those stops the process at start.

`FRONTDOOR_PROBLEM_EMAIL` is optional: one e-mail address where a person reports a problem.
The sign-up form shows it beside the trial note. Unset, the line does not render; set to
anything that is not one plain address, the process stops at start.

`FRONTDOOR_TRUSTED_PROXIES` is required: the address the edge connects from, with the
meaning `PORTAL_TRUSTED_PROXIES` has below. The front door's sign-in is limited by it too.
The counts are in the process's memory: a restart starts them again, and a second process
would count on its own. Addresses and domains are held only under a key made at start.
Each count remembers 100,000 entries, then forgets the oldest and refuses nobody.

## Limiting sign-in per client

`GET /login` and the sign-in callback are the two routes a visitor with no
session can reach. Each application can limit them per client: 30 requests per
client per route per 60 seconds, then `429` with a `retry-after` header and the
body `RATE_LIMITED`. The count is made before a cookie is opened, the token
endpoint is called or a cookie is set. The two routes are counted separately,
so a flood of one cannot use up the other's allowance, and no other route is
counted.

The limiter is **off unless** `PORTAL_TRUSTED_PROXIES` (the tenant portal) or
`CONSOLE_TRUSTED_PROXIES` (the owner console) is set. Behind the edge the socket
peer is the edge itself, so without a list of proxies to believe every visitor
would share one bucket and the limit would lock everyone out. The value is a
comma-separated list of addresses and CIDR ranges: the address the edge connects
from. A malformed value, or one with no address in it, stops the process at
start. Set it to the edge's address only: a listed peer's `X-Forwarded-For` is
believed, and only its rightmost entry, which is the address the edge itself
saw. The contract is the one `services/demo-gate` documents, and the resolver is
the shared `services/request-guard`.

A client is its IPv6 /64, or its IPv4 address. A trusted peer that sends no
usable `X-Forwarded-For` is metered as one pooled client, so a broken edge
fails towards limited, not open. Each route's client ceiling remembers 10,000
clients; when full it forgets the oldest and admits the new one, so a flood of
addresses can restart another client's count but never refuses a visitor for
lack of room.

An IPv6 request is also counted against its /48, by the same
`resolveBroad` key `services/demo-gate` uses, in a second ceiling of 300 per
route per 60 seconds (ten times a client's). A /48 holds 65,536 /64s, so a
client rotating its /64 on every request would never reach 30; it reaches 300.
A request is refused if either ceiling refuses it, and is counted against
neither when it is refused, so a /64 already over its limit does not spend its
/48's. IPv4 has no broader key and is counted once, as before. The /48
ceiling remembers 100,000 /48s and, unlike the client ceiling, **refuses** a
new /48 when full of live windows (the fail-closed policy the demo gate uses)
rather than forgetting the oldest: forgetting would let a flood of /48s reset
exactly the counts this ceiling keeps. A full table therefore turns away new
IPv6 visitors for up to a window, and never IPv4 ones.

### Accepted: a full table of /48s refuses new IPv6 visitors

Filling the /48 table takes 100,000 distinct /48s inside one window, which an
attacker needs a /31 or more to do (a /32 holds 65,536). Until the window
passes, a new /48 sees `429`; /48s already counted and every IPv4 client are
unaffected. The alternative, forgetting the oldest, lets that same flood
restart a /48's count, which is the evasion the ceiling exists to stop. The
client ceiling still forgets the oldest /64 or IPv4 address when full; the
/48 ceiling bounds how many /64s one /48 can put there, so filling it takes
at least 34 /48s.

### Accepted: the sealing key is per process

The pending sign-in cookie is sealed under a key drawn when the process starts.
A deploy or restart therefore drops every pending sign-in (the visitor sees a
`400` and starts again), and several instances behind one address would not
accept each other's cookie. This is accepted: there is one process per
application, and a restart costs a ten-minute pending sign-in at worst. It is a
line to revisit if the portal ever runs more than one process or restarts often.

## Promotion requests (owner console)

The console's `/requests` page lists the promotion requests waiting on the
owner, oldest first, from `GET /promotion-requests?state=pending`, each with its
id, tier and when it was made. Under it sit the most recent approved requests
(`state=approved`). Nav entry `NAV_REQUESTS`. An Essentials request has one
Approve button, a form post to `/requests/approve` carrying the request id; it
calls `POST /promotion-requests/{id}/approve`. A professional enquiry is listed
with no button, because the contract refuses to approve one.

- **The sign-up address.** Approve of a pending Essentials request sends the
  request's verified sign-up address in the body as `signup_address`, read from
  the demo request the owner role already reads. A request whose address cannot
  be read is not approved (the shell's fixed `FAILED`, with only the error name
  logged). The address is never logged, shown or put in an error. The contract's
  body is optional, so an older console that sends none still approves.
- **Idempotent.** The contract answers a second approve of the same request with
  the same body, so a double submit or a replayed post leaves one approval, and
  every post redirects to `/requests`, where the request is no longer pending.
- **Errors.** An id that is not a request (or not a UUID: it never reaches the
  API) redirects to `/requests/not-found`; an enquiry to `/requests/not-approvable`.
  Each is a placeholder line, and nothing is approved. Any other failure of the
  API (down, wrong credential) is the shell's fixed `FAILED` or `REFUSED`, with
  only the error name logged.
- **Who.** The page and the action are behind the console's sign-in, which admits
  the owner organisation holding the `owner` role and no one else; a tenant portal
  session has a different cookie and client and is never accepted. The action also
  checks the session's organisation is the owner's before it calls the API.
- **The API call** goes only through the generated client
  (`ghost-platform-provisioning-controller/provisioning-api`). The console
  presents its own owner credential; the tenant portal's is never given to it.
  Each call is bounded to five seconds and follows no redirect.
- **Off by default.** Without `CONSOLE_PROVISIONING_URL` the page, the action and
  the nav entry do not exist. Setting one of the two variables below without the
  other stops the process at start.

```text
CONSOLE_PROVISIONING_URL              the API's origin: https, or http for loopback or a bare service name only
CONSOLE_PROVISIONING_CREDENTIAL_FILE  a file holding the owner credential
```

**Placement.** With `CONSOLE_PLACEMENT_FILE` set, an approval also gives a real
tenant that has no place its host, slot, storage names, media bucket and image
digest, in the transaction that records the approval (`OwnerDb.approveAndPlace`,
described in `portal/data/README.md`). The file is JSON with exactly these
names, `mediaMode` optional, read once at start. Unset or empty, the console
starts and records approvals as before and places nothing; set and wrong, the
process stops at start naming the setting and never its value.

```text
hosts         ordered list of host names, filled first to last
perHostLimit  most tenants one host may hold, a whole number from 1 to 999
mediaBucket   the bucket every new tenant's media goes to
imageDigest   the image a new tenant's first deploy pins, sha256: and 64 hex digits
mediaMode     optional, gateway (the default) or s3
```

When every listed host is full nothing is allocated or recorded, the owner is
told the approval is waiting for a place, and the reconcile writes it when one
opens: raise `perHostLimit` or add a host in the file, and restart the console.
A place frees when a placed tenant's host and slot are cleared in the register
(`setPlacement` with nulls); removal is the designed route and is not built, so
today only a person holding the owner role does it. A freed slot number is never
reused: the next tenant gets one above the highest ever held.

**Do not set `CONSOLE_PLACEMENT_FILE` on ops1 until the approval checks below
are deployed.** Setting it turns placement on, and without the checks an
approval would place a customer who has not paid or has no way to sign in.

**Approval checks.** Whatever `CONSOLE_PLACEMENT_FILE` says, the console holds the
database's rules for a real tenant (it came from a trial, and the request names that
same one; paid; named; a real identity
organisation or a sign-up's own mark whose account holds its key, `portal/data/README.md`, "The approval checks payment and
sign-in") and runs them before it calls the provisioning API, so the API's ledger
never holds an approval the database refused. The queue then shows, for each
waiting request, payment, sign-in and place in fixed words (`PAYMENT_*`,
`SIGN_IN_*`, `PLACE_*`), and Approve is disabled with each reason beside it
(`APPROVE_BLOCKED_*`). A request that the API already approved is only recorded
again. A refusal that arrives after the API took the approval (a place that
filled meanwhile, a payment marked back) sends the owner to
`/requests/waiting/<reason>` (`APPROVAL_WAITING_*`: the approval is waiting and is
tried again every pass with no further click; it names no setting or value) or,
for a customer who has left, `/requests/return-refused` (`APPROVAL_RETURN_REFUSED`:
not tried again), or, for a customer who asked for erasure after the API took it,
`/requests/erasure-requested` (`APPROVAL_ERASURE_REQUESTED`: never recorded, not tried
again). A tenant with no trial to promote, a demo slot among them, is refused
at `/requests/blocked/no-trial` (`APPROVE_BLOCKED_NO_TRIAL`) before anything is sent or
recorded. The approval and the move it starts are one database transaction, from the
click and from the reconcile alike. The reconcile counts a waiting approval under its reason
(`waiting`, never `failed`), tries it again at each pass, and goes on to the
approvals after it; the queue says `APPROVALS_WAITING_*` with the count. An approval it cannot
write for any other reason is `failed`, reported once by its id, and tried again too. No
approval left unwritten stops the expiry of sign-ups: the tenants of all of them are handed to
the database, which keeps each one and lets the others go.

When only payment stands in the way, the row carries one form, a post to
`/requests/pay-and-approve` with the invoice reference. It checks the reference
as the billing screen does, then every other rule, and only then marks the
tenant paid with the reference (one database statement) and goes on as Approve
does, so the owner acts once and a click that is refused changes nothing. If it
stops after the payment was written, the same click again writes the same values
and the API answers with the approval it already holds; the reconcile writes it
meanwhile.

The tests run against the in-memory provisioning mock served through the
generated server (`services/provisioning-controller/mock`), with no database:
`test/ownerRequests*.test.ts`. Build the provisioning controller first, as for
the other linked packages.

## Tenant departures (owner console)

The console's `/departures` page starts a tenant's departure with one approval
and shows what the controller reports after it. Nav entry `NAV_DEPARTURES`. It
lists the registered tenants that have no approved departure, each with one
Approve button, a form post to `/departures/approve` carrying the tenant id; it
calls `POST /tenants/{tenant}/departure`, which records one approval with the
scope `departure` and no other. Under it, each approved departure (from
`GET /departures`) shows when it was approved and the controller's progress
events, one line each, by placeholder name.

- **Approving erases nothing, and the page never says it did.** The page says the
  approval only starts the run. It states the residual window (the one
  `renderResidualWindow` also gives the tenant's erasure page, from
  `RESIDUAL_WINDOW` in `portal/data/src/tenantErasure.ts`) only for a departure
  whose `backup_key_destroyed_at` the controller has reported, counted from that
  moment. Until then it says no residual window has begun and states no figure and
  no date. No placeholder on the page is a word for the data being gone.
- **Idempotent.** A second approve of the same tenant returns the first approval,
  so a double submit leaves one. An id that is not a UUID never reaches the API;
  a tenant the API does not know redirects to `/departures/not-found`.
- **Who.** The same as the request queue: the owner organisation holding the
  `owner` role, checked again by the action before it calls the API.
- **Off by default.** With no provisioning configuration there is no page, no
  action and no nav entry.

Tests: `test/departures*.test.ts`, against the in-memory provisioning mock. The
sabotage tests prove the owner check and the residual window's start by running
the real module and a copy with that one line broken.

## Tickets (owner console)

Every contact request at every tier is a ticket the console lists at `/tickets`,
oldest first, from `GET /tickets`: the support form, the Professional enquiry and
the Essentials request, each with its id, kind (`TICKET_KIND_SUPPORT`,
`TICKET_KIND_PROFESSIONAL_ENQUIRY`, `TICKET_KIND_ESSENTIALS`), tenant, state, when it
was raised, the contact and message the tenant gave, and every state change it has
been through. An Essentials ticket links to `/requests`, where it is approved.
Nav entry `NAV_TICKETS`. The text a tenant wrote is escaped, and shown as data.

- **Filtered by state.** `/tickets` is all of them; `/tickets/new`, `/tickets/open`,
  `/tickets/replied` and `/tickets/closed` are one state each (`GET /tickets?state=`).
  The filter is the path, never a query the page reads.
- **Moves.** A ticket is new, then the owner moves it: each row carries one button
  per move the lifecycle allows from its state (`TICKET_MOVE_OPEN`,
  `TICKET_MOVE_REPLIED`, `TICKET_MOVE_CLOSED`), a form post to `/tickets/move` with the
  ticket id, the state and the list it came from. It calls `POST /tickets/{id}/state`
  and returns to that list, where the ticket is now in its new state. The lifecycle
  is the provisioning controller's (`src/service/ticketLifecycle.ts`); the console
  writes the same table out for its buttons, `test/ownerTicketLifecycle.test.ts` fails if
  the two differ, and the API refuses any other move.
- **Errors.** An id that is not a ticket (or not a UUID: it never reaches the API)
  redirects to `/tickets/not-found`; a move the lifecycle refuses, or a state it does
  not name, to `/tickets/move-refused`. Each is a placeholder line and nothing changes.
  Any other failure of the API is the shell's fixed `FAILED`, with only the error
  name logged. The list a move returns to is one of the five list paths and nothing a
  form field invents.
- **Who, the call and off by default** are as for the promotion requests above: the
  owner organisation alone, the console's own owner credential, five seconds and no
  redirect, and without `CONSOLE_PROVISIONING_URL` there is no page, action or nav entry.

The tests are `test/ownerTickets*.test.ts`, against the same in-memory mock with no
database.

## Tests

```sh
nvm use && pnpm install --frozen-lockfile
PORTAL_TEST_DATABASE_URL=postgres://USER:PASSWORD@HOST:PORT/postgres pnpm run coverage
```

The URL is a superuser on a throwaway cluster, as for `portal/data`.

### The browser journey

`pnpm run journey` walks the promotion journey in a real Chromium (Playwright,
an exact version in `package.json`) and saves one full-page screenshot per
screen under `journey-screenshots/` (`JOURNEY_SCREENSHOT_DIR` changes it). It
needs the same `PORTAL_TEST_DATABASE_URL` as the tests, a browser
(`pnpm exec playwright install chromium`) and `pnpm run build` here, in
`services/provisioning-controller` and in the other linked packages.

The tenant portal and the owner console run as their own processes, each
configured only by the variables and files it reads in production, against the
fixture database, an HTTP test identity provider (`test/idpServer.ts`), the
provisioning mock (`services/provisioning-controller/dist/mock`) served in the
rig's own process over the fixture database, with the real documents gate
(`src/provisioning/documentsGate.ts`) in front of Approve, and an SMTP server
standing in for the mail host. Set `JOURNEY_IMAGE`
to a `registry/name@sha256:...` reference and the two applications run from that
image instead, on the host network; a tag is refused. The rig, the identity
provider and the mail double are never in the image.

- The walk is the list in `test/journey/steps/index.ts`: sign in, See my demo,
  Ask for Essentials, the owner's console sign-in, the queue with Approve, the
  Essentials site, with the tenant's home, the request's confirmation and the
  queue after the click photographed between. `PROFESSIONAL_JOURNEY` is the
  second run, the Professional enquiry to its confirmation, with the mail
  double holding one message. `REFUSED_JOURNEY` and `ACCEPTED_JOURNEY`
  (`test/journey/steps/documents.ts`) are the promotion gate: with terms and
  usage published, Approve is refused by name and the request stays waiting; once
  the tenant has accepted both, Approve proceeds. These walks sign in as a customer the
  rig makes with the product's own writers (request, trial, sign-up), as the same person
  who signed up; the rig stands in for the invoice being paid.
  `NO_TRIAL_JOURNEY` is the refused case: a demo slot's request, stopped by name. To add a screen, add one `JourneyStep`: whose page
  it is, how to reach the screen, and the placeholder text it must show.
- Each delivered feature with a screen has its own walk in the same file, with
  its own screenshot directory (one CI artifact each): `MODERATION_SETTINGS_WALK`
  (a real tenant's settings page, with a save, and a demo slot's),
  `SUPPORT_TICKET_WALK` (a ticket from the home screen and the email it sends),
  `DOCUMENT_SET_WALK` (the seeded terms and sub-processor lists, then the tenant's
  acceptance; call `seedDocumentSet` first) and `OWNER_PUBLISHES_DOCUMENT_WALK`
  (the owner publishes in the console, the tenant's page shows it). A step may
  carry a `verify`, a check on what its action left outside the page. The rig
  seeds a health reading for both tenants and signs in a real tenant (`realTenant`
  actor) as well as the demo's administrator. A feature with no screen has no walk.
- A step whose screen lacks that text fails the walk and is saved as
  `<position>-<id>-FAILED.png`. The control case drops the owner's Approve: the
  Essentials site screen then shows the demo placeholder and the walk fails
  there.
- The identity provider listens on loopback only, refuses to start under
  `NODE_ENV=production`, and is kept out of `dist`, the image and every import
  in `src/` by `test/testOnlyGuard.test.ts`.
- CI: `.github/workflows/portal-apps-journey.yml` walks the build of the
  checkout on every pull request. Every other run walks a pushed image, never a
  checkout build: the digest given to a manual run (`sha256:<64 hex>` or the full
  `ghcr.io/branchleft/portal-apps@sha256:<64 hex>`, for example the one an
  environment pins), else the newest image a successful build on main pushed (a
  manual run with no input, and a push of the scripts the image does not hold),
  and the image for a commit after `portal-apps-image.yml` has passed on main. A
  run that cannot name a digest fails. It verifies the digest's attestation first
  (signer: that image workflow on `refs/heads/main`) and refuses on a mismatch,
  shows that an unattested image is refused, pulls that exact digest, and checks
  the image holds no test identity provider or credential. Each walk's screenshots
  are the artifact `portal-journey-<directory>`.

## Signing in to a trial site

A running trial's page has one button. It opens the trial's own `/__gate/start`
(`services/demo-gate/README.md`, "The arrival link"), which sends the browser to
`GET /trial/open?site=&slot=&tie=`. The front door signs a link only for the signed-in customer's
own running trial at `site`, and sends the browser back to it. The link lasts 60 seconds, works
once, and only in the browser whose secret hashes to `tie`. One address may have 20 in ten minutes.

`slot` is taken from the request: the front door's database login cannot read the slot binding.
That is safe because the trial's Ghost accepts only its own name and its own owner's address, so a
wrong slot makes a link that opens nothing.

| Variable                           | Notes                                                                             |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `FRONTDOOR_TRIAL_ZONE`             | The zone trial sites sit under. Set with the key, or not at all.                  |
| `FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE` | The control plane's Ed25519 private key (PEM). Unset: no button, no `/trial/open`. |

This program then holds a key that opens every trial's admin, and no paid site's.
