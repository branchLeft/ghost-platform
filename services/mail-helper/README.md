# mail-helper

A per-site SMTP helper that sits beside a Ghost container. Ghost's SMTP host is this service. For each single
email it does one of three things:

1. **Before a Mailgun key is set:** passes exactly two kinds to the site's spool: a staff set-password link, and a
   staff device sign-in code. Everything else is refused.
2. **After a key and a domain are set:** sends the message through the customer's own Mailgun. The spool is not used.
3. **Otherwise** (a key without a domain, or a domain without a key): refuses everything, and the reply names the setting.

No queue is kept. A 250 is given only after the spool or Mailgun has accepted the message. A permanent refusal is a 5xx;
a temporary one is a 4xx. The whole send has one time limit, `SEND_BUDGET_MS`, which must be under Ghost's own 5 s
connection and greeting time-outs (render-core renders them).

## Verdicts, classes and what is logged

Each message writes one line: `{"verdict": ..., "class": ..., "mode": ...}`. `verdict` is `forwarded`, `sent`,
`refused` or `deferred`. Nothing else is written: no address, subject, code, key, domain or Mailgun answer. `/healthz`
returns `{status, counts}` with the four counters only. A test checks this over a run that carries every private value.

## Ports, environment and the database

| Name                           | Default         | Meaning                                                                                |
| ------------------------------ | --------------- | -------------------------------------------------------------------------------------- |
| `SITE_URL`                     | none (required) | The site's https origin, e.g. `https://<site>`. The reset-link shape is built from it. |
| `SPOOL_HOST`                   | none (required) | The spool's SMTP host name.                                                            |
| `SPOOL_PORT`                   | 25              | The spool's SMTP port.                                                                 |
| `SPOOL_USER`, `SPOOL_PASSWORD` | unset           | Optional spool SMTP login. The password is never logged.                               |
| `SMTP_PORT`                    | 25              | Listen port for Ghost. Not published outside the site's network.                       |
| `HEALTH_PORT`                  | 8080            | `/healthz`, listened on 127.0.0.1 only.                                                |
| `SEND_BUDGET_MS`               | 4000            | One time limit per message, 1 to 4999.                                                 |
| `MAX_MESSAGE_BYTES`            | 262144          | Message size cap; larger messages get a 5xx.                                           |
| `MAX_SESSIONS`                 | 16              | Simultaneous SMTP sessions, 1 to 64.                                                   |

Ghost's side (not this service's): `mail__options__host=<this service>`, port `SMTP_PORT`, the same timeouts render-core renders.

Database: the service reads two things and nothing else. The two statements are in `src/store.ts`:

1. `SELECT \`key\`, \`value\` FROM \`settings\` WHERE \`key\` IN ('mailgun_api_key', 'mailgun_domain', 'mailgun_base_url')`
2. `SELECT \`email\` FROM \`users\` WHERE LOWER(\`email\`) = ? LIMIT 1`

Needed from the database login (a narrower login is the owner's call; column grants on `settings`: `key, value`; on `users`: `email`):
`SELECT` on those two tables only.

Database environment (names only): `DB_HOST` (required), `DB_PORT` (3306), `DB_NAME` (required; Ghost's database name), `DB_USER`
(required; Ghost's login name), `DB_PASSWORD` (empty by default; never logged).

Driver: `mysql2` pinned to exactly `3.26.7`, the version Ghost 6.85.0 pins in its `ghost/package.json`. One connection is opened
per message on first use and ended when the message ends; the time limit destroys it. TLS is on with `rejectUnauthorized: false`,
the same as Ghost's own connection (render-core renders `database__connection__ssl__rejectUnauthorized: false`). Multiple
statements are off. Any driver error becomes a class name, `database_connect_failed` or `database_query_failed`, with a 4xx.
The driver is loaded when the first message needs it, so a missing driver refuses messages instead of stopping the process.

**The lockfile is not committed.** `pnpm-lock.yaml` for this package must come from the CI lockfile job
(`generate-lockfile.yml`, dispatched with `package_dir=services/mail-helper`) before the Docker build or the CI job can run
`pnpm install --frozen-lockfile`.

## Ways it refuses (verdict class)

`recipient_count`, `recipient_not_ascii`, `recipient_malformed`, `recipient_not_staff`, `message_unparseable`, `from_missing`,
`shape_unknown`, `setting_missing` (the reply names the setting), `setting_invalid` (names it too), `database_unreadable`,
`budget_exceeded`, `spool_refused`, `spool_deferred`, `spool_unreachable`, `key_rejected`, `domain_not_found`,
`mailgun_server`, `rate_limited`, `timeout`, `network`, `redirect`, `unexpected_answer`, `internal_error`, `structure_refused`,
`database_connect_failed`, `database_query_failed`.

## Pre-key rules and their sources

A message passes before a key only if its raw shape, its subject, its HTML and its text part all match Ghost's own mail.
Ghost 6.85.0 sources, read at tag `v6.85.0`:

| Piece                                                                            | Source                                                                                                                                                                             |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Set-password subject `Reset Password` (English; translated subjects are refused) | `ghost/core/server/auth/passwordreset.ts` lines 22 and 230                                                                                                                         |
| Set-password HTML (`src/templates.ts`, `RESET_PASSWORD_HTML`)                    | `ghost/core/server/lib/mail/templates/reset-password.html` lines 1 to 156; variables at lines 125, 130, 131, 141                                                                   |
| Set-password text part (words compared, not the converter's layout)              | `ghost/core/server/lib/mail/email-content-generator.js` lines 46 to 49; `ghost/core/server/auth/passwordreset.ts` line 232                                                         |
| Set-password link `<site>/ghost/reset/<token>/`                                  | `ghost/core/server/auth/passwordreset.ts` lines 212 to 214                                                                                                                         |
| Sign-in code subject `<6 digits> is your Ghost sign in verification code`        | `ghost/core/server/auth/emails/sign-in-code.ts` line 91                                                                                                                            |
| Sign-in code HTML, with and without the new-device sentence (`src/templates.ts`) | `ghost/core/server/auth/emails/signin.ts` lines 32 to 198; the sentence is at line 154                                                                                             |
| Sign-in code is HTML only, with no text part                                     | `ghost/core/server/auth/emails/sign-in-code.ts` lines 89 to 93                                                                                                                     |
| Reset token encoding                                                             | `ghost/core/server/auth/passwordreset.ts` lines 213 to 214, calling `@tryghost/security`, which is not in the Ghost tree; its alphabet `[A-Za-z0-9_-]` is assumed and not verified |

The two `src/templates.ts` constants were rendered from these files by a one-off script; the sign-in HTML was produced by
Ghost's own TypeScript with sentinel values, so the stored template is exactly what Ghost emits, with each variable as `{{name}}`.
A message passes only if its whole HTML matches the template, each variable within its own limit: site title 1 to 200 characters
with no `<`, `>`, `"`, `&` or control character; device and location 0 to 100 characters with the same exclusions;
the reset link exactly `<site origin>/ghost/reset/<1 to 512 of A-Z a-z 0-9 _ ->/`; the recipient address as the envelope
recipient in lower case. Nothing else fits.

Before any of that, the raw message is checked (`src/structure.ts`): headers may be only From, To, Subject, Date, Message-ID,
MIME-Version, Content-Type and Content-Transfer-Encoding; From and To name one address each; each appears once; no Cc, Bcc or
Reply-To. The body is either one `text/html` part or one `text/html` part with one `text/plain` part, in that order or not;
no attachment, no disposition, no nested multipart, no other type. The text part, when there is one, must carry the same words
as the HTML.

## Mailgun

`POST <base>/v3/<domain>/messages`, basic auth `api:<key>`. The base is https to `api.mailgun.net` or `api.eu.mailgun.net`
only; an empty base uses the US host. Redirects are not followed. The sender is `"<caller name>" <noreply@<domain>>`; Reply-To
is the message's own, or the caller's address when it has none.

## Tests

Run through the rig's nearest environment (see below). Red was recorded first in the commit that added the tests.

- `test/classify.test.ts`: both kinds pass; invitation, staff notice, staff notice quoting six digits, member code, member link,
  reset link to another site, a device-looking subject with a members link, an unknown shape, two reset links, a reset link
  without the trailing slash, and a device subject with extra words are all refused. Upper-case recipient lower-cased;
  non-ASCII and malformed recipients refused.
- `test/smtp.test.ts`, before a key: staff reset and device code pass to a fake spool, and 250 is given only after the spool
  accepts; each refused kind gets a 5xx and never reaches the spool; two recipients and a Cc are refused whole; upper-case staff
  address passes in lower case; database down gives a 4xx; spool 5xx, 4xx and down; spool silent inside the time limit; size cap.
- `test/smtp.test.ts`, after a key: every kind goes to Mailgun and none to the spool; the sender and Reply-To; Mailgun 200 is 250;
  401 is a 5xx, 503 a 4xx, silence a 4xx inside the limit, a redirect a 5xx and is not followed; a key without a domain, a domain
  without a key, a malformed domain and a base outside the two hosts all refuse and name the setting; removing the key returns to
  the pre-key rules with nothing kept.
- `test/mailgun.test.ts`: 200, 401/403, 503, silence, redirect; base-URL allow-list.
- `test/store.test.ts`: the settings read; empty means absent; database down; staff match in lower case; a row changed between
  two sends is seen on the next.
- `test/config.test.ts`: `SITE_URL`, `SPOOL_HOST`, and the budget bound under 5 s.
- `test/health.test.ts`: `/healthz` shape.
- `test/logs.test.ts`: a run with every private value present writes none of them to a log line.

## Not proven here

- The MySQL driver and the real database login (not built; see above).
- The real Ghost image and the real spool (the Ghost-image test is not this service's; it needs the built image).
- The token alphabet of Ghost's reset link: the test uses `[A-Za-z0-9_-]`, unverified against Ghost's encoder.
- Mailgun over the real network: not probed from an app host.
- Memory limit and throughput.
- `pnpm-lock.yaml` is not committed. The CI refresh job must create it for this new workspace package before the Docker build can
  run `pnpm install --frozen-lockfile`.

## Not this service's

- render-core: the compose change that makes this service Ghost's SMTP host, and the environment it renders.
- The database login: the narrower login and its two column grants.
- Any workflow file, and the test on the real image.
- Any DNS or public name.
