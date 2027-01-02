# identity

Zitadel as configuration. From a tenant list this service reconciles one
organisation per tenant, plus one project holding **three OIDC applications**
(the owner console, the tenant portal and the prospect front door), and it
verifies that a token belongs to the application and the tenant presenting it.
Design:
`ghost-platform-docs/19-try-it-now-design/08-portal.html` §02, §03, §11.

It touches no instance on its own: the reconciler runs only when an operator
points it at one.

## What it holds

- **Three clients, never one with role checks.** `owner-console`, `tenant-portal`
  and `prospect-front-door` are separate public PKCE clients with separate
  hostnames and redirect URIs. There is no client secret to create or custody.
- **Three roles in one project.** `owner` (the console), `tenant-admin` (the
  portal, for a user of a tenant's own organisation) and `prospect` (the front door,
  and the portal for the customer who signed up). A tenant organisation is granted
  `tenant-admin` only, so `owner` is unobtainable for a tenant's user rather than
  merely unchecked. The prospect organisation (`branchleft-prospects`) is granted
  `prospect` only and is neither the owner's nor a tenant's. One tenant role
  serves MVP (one login per tenant); a second role is a new entry in
  `src/desired.ts` and one grant row, not a new shape.
- **A confirmed address for prospects.** An access token carries no address, so the
  prospect application's verifier is wrapped in `withConfirmedAddress`: once the token
  has passed, the sign-in service is asked who it belongs to (`/oidc/v1/userinfo`), and
  the answer must hold the same subject and an address with `email_verified` true, or
  the sign-in is refused. The tenant portal asks the same of a customer who signs in as
  a prospect, and keeps no address. The console never reads one.
- **One organisation per tenant**, named `tenant-<slug>`, plus the owner's own
  organisation. The tenant a request belongs to comes from its verified token and
  nothing else: the organisation it carries or, for a customer who signed up (all in
  the one prospect organisation), its subject.

## Hostnames are inputs

The console, the portal and the sign-in service each need their own name, and
the set is refused if any two match. No hostname is a constant here: Zitadel
fixes its external domain when an instance is first initialised, so the operator
decides them.

## Configuration

```json
{
  "hostnames": { "console": "...", "portal": "...", "frontdoor": "...", "identity": "..." },
  "tenants": [{ "slug": "alpha", "displayName": "ALPHA" }]
}
```

```bash
pnpm run build
ZITADEL_URL=https://<identity hostname> ZITADEL_TOKEN_FILE=/path/to/token \
  node dist/cli.js config.json outputs.json
```

### Checking before a run

`--check` makes the same run read-only: it reads the instance and says, per object,
whether it is as wanted, would be created, or differs. It changes nothing in
Zitadel, writes no identifiers file (an outputs path is refused) and no password
file, and prints only a kind and a name per object (the mail provider as
`provider`): never a token, an address or an identifier value.

```bash
ZITADEL_URL=https://<identity hostname> ZITADEL_TOKEN_FILE=/path/to/token \
  node dist/cli.js --check config.json
```

```text
as-wanted organisation branchleft-owner
would-create organisation tenant-alpha
differs grant tenant-alpha
summary 1 as-wanted, 1 would-create, 1 differs
```

Exit status: 0 every object is as wanted; 3 something would be created or differs
(on an instance nobody has set up, every object would be created except the three
that differ from what the instance starts with: the two sign-up settings and the
log-in branding, so the first check exits 3); 4 the instance could
not be read (stderr says the status or that there was no answer, never a path); 2
the command line or configuration is
unusable. It runs the reconciler itself against a client that reads the instance
and stops every write, so what it says is what a run would decide; any client
method not named as a read is stopped by default.

The return address is `CALLBACK_PATH` (`/auth/callback`), exported from
`src/index.ts`: the reconciler registers it and both portal applications send
and serve it from that one constant, and `portal/apps/test/redirect.test.ts`
fails if the two differ. For a local run against a throwaway instance only,
`--local-dev-console-origin=http://localhost:PORT --local-dev-portal-origin=http://localhost:PORT --local-dev-frontdoor-origin=http://localhost:PORT`
registers plain-HTTP loopback addresses with Zitadel's development mode on. Only
the command line can ask for this (never the configuration file), both origins
must be loopback `http`, and every production application keeps development
mode off.

To take the tenant list from the tenant register instead of the file, export the
register as a JSON array of `{ "tenantName": ..., "kind": ... }` rows and pass
`--register=<file>`; the configuration then names no tenants. Only named `REAL`
rows become tenants (`src/register.ts`). The export is the only place customer
names exist, so the file never goes in the repository.

The credential is read from a file, never argv or the environment. Output per
action is `created`, `updated`, `unchanged` or `drift`; a second run against an unchanged
list writes nothing. **Drift is reported, never overwritten** (exit status 1): a
redirect URI or a grant that differs from the list was changed by someone.
Nothing is ever deleted; removing a tenant's organisation is a person's call.
`outputs.json` carries the organisation ids, project id and the two client ids,
none of which is a secret.

## Verifying a token

An application calls `createTokenVerifier(...).verify(rawBearerToken)` (the only
verdict-producing export of `src/index.ts`). It checks, in order: shape and size;
a **pinned signing algorithm** (RS256 only unless widened on purpose; `none`, any
HMAC and any elliptic curve have no verifier at all); a published key for the
token's `kid`, fetched from the issuer's `/oauth/v2/keys` (an unknown `kid`
triggers at most one refetch per interval; the whole set is dropped and fetched
again once it is older than `maxCacheSeconds`, ten minutes by default, so a key
the issuer has withdrawn stops verifying; each fetch is abandoned after
`fetchTimeoutMs`, five seconds by default; an unreachable, slow or empty key set
is a refusal, never a fall back to the old keys);
the signature; then the claims (`src/tokens.md`). Any failure returns a fixed
reason carrying nothing from the token.

The claims check requires the sign-in service as issuer, the application's own
client id in the audience **and as the `client_id` claim**, a live expiry, the
application's role granted to the user's own organisation, and an organisation
the application admits: `allowedOrgIds` is required. The console gives the owner's
organisation as a fixed set. The tenant portal gives a function instead, which
`createTokenVerifier` asks about the token's one organisation, afresh for each
token and only after the signature, issuer, audience, expiry and role have
passed; the portal answers from its register, so a tenant added after the portal
started is admitted with no restart and a removed one is not. Only an answer of
exactly `true` admits: `false`, any other value, a throw and a rejection all
refuse. A role alone never admits, so an owner-organisation user holding
`tenant-admin` is refused by the portal. An empty set admits no one.

Read from a live instance: Zitadel lists _every_ application of the project in
`aud`, so the audience alone cannot tell the portal's token from the console's;
`client_id` is what does. Each application must request the scopes
`openid`, `urn:zitadel:iam:org:projects:roles` and
`urn:zitadel:iam:user:resourceowner`, so the roles and the organisation claim are
present.

## Owner recovery

`src/recovery.ts` is the way back into the owner organisation when sign-in is
what is broken. It is a command run on the identity host, not a service:
nothing listens, and it never calls the portal or the console. It refuses
unless every condition holds: the sign-in address is a loopback address; the
recovery credential was staged within the age limit (30 minutes by default, 60
at most) as a plain file owned by the running user and closed to everyone else;
the output is a terminal; the credential and the user belong to the owner
organisation; and the audit file can be appended to. It writes an audit line
first and one at the end of every attempt, refused or not, and acts on nothing if
the first cannot be written. It checks and reads the staged credential through
one file descriptor opened without following a link, consumes the staged file,
and then unlocks or reactivates the user if needed and sets a one-time password
that must be changed at first sign-in. It does not reset a second factor.

Known limits: a process that has taken the loopback port while sign-in is down
would receive the credential; "single use" covers the staged file only, so the
token stays valid until it is rotated; and an organisation-owner token works
from anywhere that can reach the sign-in service.

The owner's procedure, and how the credential is stored and rotated, is in
`ghost-platform-docs`, `owner-console-recovery-runbook.md`.

## One login per customer

A customer makes one login, with their email address, when they sign up at the front
door. It lives in the prospect organisation for as long as they are a customer, and it
is what they sign in to the tenant portal with: there is no second login, no second
password, no invitation to accept and no organisation of their own to make. It works
from the moment they sign up, before the owner has approved anything.

- **What names the tenant.** Every customer shares the prospect organisation, so the
  portal never reads a tenant from it. It takes the token's verified subject and asks
  its register for the tenant that subject signed up (`portal/apps/README.md`, "How the
  tenant is bound").
- **What the login may do.** It holds `prospect` and nothing else. The console asks for
  `owner` in the owner's organisation, so a customer's login is refused there.
- **The organisations of the tenant list** (`tenant-<slug>`, role `tenant-admin`) are the
  other way in, unchanged: a tenant whose register row names an organisation is
  reached by that organisation's own users.

`test-local/oneLogin.local.test.ts` proves it against a real instance: one user, whose
login name is an email address, signs in to the front door and the portal as the same
subject, and is refused by the console's check.

**Sign-up forms are off.** The reconciler sets two things before it makes any
organisation or user: the default login policy's `allowRegister` is false, and the
instance restriction `disallowPublicOrgRegistration` is true. Accounts are made for
approved customers, by the step that attaches a customer to their site; the sign-in
service's own sign-up forms are not used. Both settings sit together as
`SIGN_UP_FORMS_OFF` in `src/desired.ts`, so a later change to either is one deliberate
edit there.

- **The login policy write replaces the whole policy.** The reconciler reads it and
  sends back every request field exactly as read (the list is typed over every
  field of the policy), changing only `allowRegister`. Fields the read carries that
  the request does not take (details, isDefault, the second and multi factors, the
  identity providers) are not sent.
- **The restriction write sends only its flag.** An absent allowed-languages list
  leaves the languages as they are (v4.19.4 `language_converter.go`).
- **No organisation has a login policy of its own.** Neither the reconciler nor
  `attach` creates one, so every organisation follows the default.
- **The prospect organisation follows the default too.** `branchleft-prospects` has
  no policy of its own, so with the default closed, self-registration into it is
  closed as well. Whether the front door needs that is not decided here.
- The check reports each setting as `differs` until it is set, and writes nothing.

## Log-in branding

The reconciler also sets the sign-in service's instance branding: the light
theme only, primary colour `#3255a4`, background `#fafaf7`, font colour
`#000000`, the "Powered by" watermark off, and the logo and the Jost font from
`assets/`. The login-name suffix and the warning and dark colours are not
declared, so a run leaves them as the instance has them.

- **Decided on the active policy.** Zitadel keeps a draft and an active copy. The
  reconciler reads the active policy and the bytes behind its asset URLs; it
  writes only when a value or an asset differs. A change updates the draft,
  uploads both assets to it, and activates it. A failed step is an error.
- **Assets are compared by content.** A logo's URL carries a new id on every
  upload, so the URL cannot say whether the logo is right; the served bytes can.
- **Assets are files beside `dist/`.** The command reads `assets/wordmark.svg`
  and `assets/jost.woff2` and refuses to run, before any write, if either is
  missing. The reconciler itself reads no files.
- **The font is Jost, under the SIL Open Font License 1.1.** Its licence text is
  pinned in `themes/manifest.json` (`serviceFonts`) and kept at
  `themes/licences/jost/OFL.txt`; the copy shipped beside the font is
  `assets/licences/jost/OFL.txt`. A test in `themes/` fails if either copy
  differs from the pin, or if the shipped font differs from its hash.
- **The wordmark is not under the code licence.** `assets/wordmark.svg` is
  BRANCHLEFT LTD's own mark, taken from its own public website. The repository
  licence (PolyForm Shield 1.0.0) covers the code and gives no right to the mark;
  the repository carries no separate trademark notice. The LICENSE's own notice
  applies: `Required Notice: Copyright BRANCHLEFT LTD`, all rights reserved.
- **Anonymous reads of assets.** Zitadel serves them without a credential, so
  the asset read sends none. The upload uses the same token as every other call.
- **Permission.** The label policy calls and the uploads need `iam.policy.read`
  and `iam.policy.write`, which the `IAM_OWNER` role holds with `iam.write`, the
  permission the reconciler already needs for the mail provider.

## Outbound mail

The sign-in service sends every verification code, initialisation code,
password reset and invitation by email, and Zitadel sends none until it has a
mail provider. An optional `smtp` block in the configuration names one:

```json
{
  "smtp": {
    "host": "<mail host>",
    "port": 587,
    "senderAddress": "<sender>@<product domain>",
    "senderName": "<NAME>"
  }
}
```

```bash
ZITADEL_SMTP_PASSWORD_FILE=/path/to/password \
  ZITADEL_URL=... ZITADEL_TOKEN_FILE=... node dist/cli.js config.json outputs.json
```

- **The password is a file, never configuration.** It must be a plain file
  closed to other users, opened without following a link, printable ASCII on
  one line. The variable must be set when there is an `smtp` block and unset
  when there is not, so a password is never silently ignored.
- **The account name is the sender address.** The mail host accepts a sender
  only if it is the authenticated account's own address, so there is no separate
  user setting to get wrong.
- **TLS is required.** `tls` defaults on and the port must then be 587
  (STARTTLS). `tls: false` is accepted only for a single-label host such as
  `localhost`, which can never be a real mail host, so a plaintext submission to
  the internet cannot be written. The local proof is the only user of it.
- **A changed password replaces the provider.** Zitadel v4.19.4 accepts a
  password change on an existing provider and then keeps authenticating with the
  old one, which the local proof showed. So any change (the password included)
  creates a new provider, activates it, and then removes this reconciler's
  old ones. Zitadel never returns a stored password, so the change is
  noticed from a scrypt digest of the password, salted with every setting,, written into the
  provider's description next to a `branchleft-managed` marker. A provider
  without the marker is never replaced or deleted: if one is active the run
  reports drift and changes nothing.
- **Sending is off the request path, but one hung mail host holds the queue.**
  The local proof shows Zitadel answers a request that sends mail in tens of
  milliseconds while the mail host hangs or refuses, and connects afterwards
  from its own background handler. It also showed that while one connection
  hangs, the codes behind it are not sent, and the ones in flight are lost when
  the connection ends; Zitadel does not retry. A person asks for a new code.

## Proof against real containers

`local/prove.sh` starts a throwaway Zitadel and PostgreSQL in Docker. It first
rehearses an upgrade on one database. The previous Zitadel version (both versions
are pinned by digest in `prove.sh`) makes the database and a person signs in. A copy of the
database is taken the way production's backup takes it. That version stops; the
pinned version starts on the same database with `start-from-setup`, login only,
as production runs it; then the reconciler's check, a sign-in, a password reset
and an invitation are proven again (`test-local/upgrade.local.test.ts`). The log
records how long each start took.

A probe then starts the previous version on the upgraded database, with nothing
restored. If it becomes ready, the proof runs a sign-in, the reconciler's check, a
password reset and an invitation there, one line each, and a last line that says
whether all four were yes. Each answer is recorded; none of them fails the script.

The rehearsal then goes back: it restores the copy, starts the previous version
on it, and proves that the person made before the upgrade signs in while the
people invited after the upgrade, and during the probe, are gone. The pinned
version starts again on the restored copy. The rest of the proof then runs on
the pinned version, on a new and empty instance (made without the restriction on
public organisation registration that 4.23.2 sets by default, so that the
reconciler is seen to set it): it reconciles a two-tenant list and asserts the second run
changed nothing and each tenant holds `tenant-admin` only; signs real users in through the code-and-PKCE
flow; checks that Zitadel refuses organisation A's user a token for organisation
B; and checks that a real console token is refused by the portal check and the
reverse. Tokens are signature-verified against the instance's published keys.
It then removes the containers and volumes. It needs Docker and creates nothing
in any cloud. CI runs it in the `real-zitadel` job of `identity-ci.yml`.

### Going back to the previous version

The rehearsal goes back by restoring the copy taken before the upgrade, and
that restore is proven in CI. The operator's own steps for going back are kept
outside this repository.

## Known limits

- **Drift detection is partial.** The reconciler reads back, and reports drift
  on, only each application's redirect and post-logout URIs and each tenant
  grant's role set. A changed application type, authentication method, grant
  type, token type, role assertion or project check setting on something that
  already exists is not noticed. Creation sets them correctly; a later edit made
  by hand would pass unseen.
- Nothing is deleted: a tenant removed from the list keeps its organisation.
- Every call to the sign-in service, from the reconciler and from owner
  recovery, is bounded to 30 seconds per request by default. A timeout is
  reported as a failure: the reconciler raises a timeout error, and recovery
  refuses with an `api-error` that names only the path. It is never retried.

## Tests

`pnpm run test:unit`; `pnpm run coverage` enforces the thresholds in
`vitest.config.ts`.

It also starts a small SMTP sink standing in for the mail host (`local/sink.mjs`)
and proves: the provider is configured and a second run writes nothing; a
verification code is delivered authenticated as, and sent as, the sender; a
rotated password is applied; and a request that sends mail is answered within a
few seconds while the mail host hangs or refuses, with a control showing the
hung host does hold a client that waits on it.

The sink reads its behaviour from `/state/mode` on every connection (`ok` accepts and records, `stall` accepts and never speaks, `refuse` answers 421) and logs each connection and message to `/state/sink.ndjson`; it checks the password but never records it.
