# mail-helper

A per-site SMTP helper that sits beside a Ghost container. Ghost's SMTP host is this service. For each single
email it does one of three things:

1. **Before a Mailgun key is set:** sends to the site's spool only two kinds of mail, a staff set-password link and a
   staff sign-in code. It never forwards the incoming message: it takes one link or one code from it and writes a new
   mail from a fixed template. Everything else is refused.
2. **After a key and a domain are set:** sends the message, as it came, through the customer's own Mailgun. The spool is not used.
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
| `SENDER_ADDRESS`               | none (required) | The one plain address used as the From header and the spool's MAIL FROM, e.g. `hello@<slug>.<sending domain>`. Refused at start if missing, malformed, with a display name, more than one address, or a line break. |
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
`reset_link_missing`, `reset_link_ambiguous`, `code_subject_unknown`, `code_missing`, `code_ambiguous`, `setting_missing`
(the reply names the setting), `setting_invalid` (names it too), `database_unreadable`, `budget_exceeded`, `spool_refused`,
`spool_deferred`, `spool_unreachable`, `key_rejected`, `domain_not_found`, `mailgun_server`, `rate_limited`, `timeout`,
`network`, `redirect`, `unexpected_answer`, `internal_error`, `database_connect_failed`, `database_query_failed`.

## Pre-key rule and its sources

Be strict about what goes out, not about how it came in. Before a key, the incoming mail is read for two things only.
Everything else in it (headers, parts, attachments, free text, the caller's name, the site title, every other link) is dropped.

- **Recipient.** Exactly one envelope recipient, a plain ASCII address and a staff row (`src/ghost-mail.ts` `checkRecipient`,
  `src/store.ts` `isStaffAddress`). A second `To` address, or any `Cc`, is refused whole.
- **Set-password link.** Exactly one distinct link `<site origin>/ghost/reset/<token>/` in the HTML or the text part, where the
  token is 1 to 512 characters of `A-Z a-z 0-9 _ -`. Two different such links are refused; none is refused. A link to another
  host is not counted, and is not carried over. The subject is not read, so a translated subject still passes.
- **Sign-in code.** The subject must be `<6 digits> is your Ghost sign in verification code`. Ghost does not translate it.
  The HTML's code element (`>`, optional blanks, the digits, optional blanks, `<`) must show that same code and no other.

The outgoing mail is then built from a fixed template: `From: <SENDER_ADDRESS>`, one `To`, our own `Date` and `Message-ID`,
`text/plain` only, and Ghost's English wording with the link or the code filled in. The spool gets the same `SENDER_ADDRESS` as
its envelope `MAIL FROM`. The site title is never used; the site's host stands in for it in the wording and the `Message-ID`
only, never in the sender. The spool receives those bytes and nothing else. `test/smtp.test.ts` asserts on those bytes.

The spool accepts a sender only when its domain is the site's registered sending domain and its local part is the one the
credential is bound to (`services/mailgun-shim/src/senderAuthorization.ts`, `boundSender`). A site at its own domain would
therefore get a 550 from a `noreply@<site host>` sender, so the sender is a setting, not derived from the site.

`SENDER_ADDRESS` is filled from the same value that fills a site's own sending address today: `renderSendingAddress` in
`render-core/src/mail.ts` line 74 (the provisioning path reads it through `render-core/src/environment.ts` line 467, `mail__from`,
and `render-core/src/settings.ts` line 95). This package does not change that controller.

Ghost 6.85.0 sources, read at tag `v6.85.0` (the wording is Ghost's English; the site's title is replaced by its host):

| Piece                                                | Source                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Set-password subject `Reset Password`, and the link  | `ghost/core/server/auth/passwordreset.ts`: `messages.resetPassword`; `urlJoin(adminUrl, 'reset', token, '/')`                         |
| Set-password body wording                            | `ghost/core/server/lib/mail/templates/reset-password.html`: "Hey there!", "You can use this link to create a new password for your account on", "If you have any trouble, you should contact your site administrator for help." |
| Reset token encoding `[A-Za-z0-9_-]`                 | `@tryghost/security` `encodeBase64` (`packages/security/lib/url.ts` in TryGhost/framework): `+` becomes `-`, `/` becomes `_`, padding is removed |
| Sign-in code subject                                 | `ghost/core/server/auth/emails/sign-in-code.ts`: `` `${code} is your Ghost sign in verification code` ``                             |
| Sign-in code body wording (English)                  | `ghost/core/server/auth/emails/signin.ts`: "Sign in verification", "For security verification, enter the code below to sign in to", "If you didn't try to sign in recently, you can safely ignore this email to deny access." |
| Sign-in code is six digits                           | `ghost/shared/better-auth/plugins/device-verification.ts` (`randomInt`, padded to six)                                                |

The sign-in body is translated on a non-English site. The subject and the code are not, so the code is read from the subject and
checked against the body's code element. Ghost's own mail carries a `Sender` header, both parts and the link twice; none of that
is needed, and none of it is copied.

## Mailgun

`POST <base>/v3/<domain>/messages`, basic auth `api:<key>`. The base is https to `api.mailgun.net` or `api.eu.mailgun.net`
only; an empty base uses the US host. Redirects are not followed. The sender is `"<caller name>" <noreply@<domain>>`; Reply-To
is the message's own, or the caller's address when it has none.

## Tests

Run through the rig's nearest environment (see below). Red was recorded first, in the commit that added the tests.

- `test/ghost-mail.test.ts`: the recipient check; the reset-link rule (one link, repeated is fine; two is refused; none, another
  host, a look-alike host or plain http is refused; the token alphabet and the 512 cap); the code rule (the subject's six digits,
  one shown code; a different shown code or none is refused; five or seven digits refused); the fixed reset and code mails, byte
  for byte; a title with `& " <` never reaches the output; an attachment, an extra sentence and a second link are not carried
  over; hostile input finishes inside one second.
- `test/smtp.test.ts`, before a key: Ghost-shaped mails (nodemailer, with `Sender`, both parts, the link twice, a translated
  sign-in body) pass, and the spool receives exactly the fixed mail; a member code, an invitation, a staff notice, a link to
  another site, two links, a code body that differs from its subject, a Cc, two recipients and a database that is down are
  refused; the caller's name, reply-to and attachment never reach the spool; spool 5xx, 4xx and down; spool silent inside the
  time limit; size cap.
- `test/smtp.test.ts`, after a key: every kind goes to Mailgun, as it came, and none to the spool; the sender and Reply-To;
  Mailgun 200 is 250; 401 is a 5xx, 503 a 4xx, silence a 4xx inside the limit, a redirect a 5xx and is not followed; a key
  without a domain, a domain without a key, a malformed domain and a base outside the two hosts all refuse and name the
  setting; removing the key returns to the pre-key rules with nothing kept.
- `test/mailgun.test.ts`: 200, 401/403, 503, silence, redirect; base-URL allow-list.
- `test/store.test.ts`: the settings read; empty means absent; database down; staff match in lower case; a row changed between
  two sends is seen on the next.
- `test/mysql.test.ts`, `test/mysql.driver.test.ts`: the per-send database seam and the driver.
- `test/config.test.ts`: `SITE_URL`, `SPOOL_HOST`, and the budget bound under 5 s.
- `test/health.test.ts`: `/healthz` shape.
- `test/logs.test.ts`: a run with every private value present writes none of them to a log line.

## Not proven here

- That the real Ghost 6.85 image sends mails of the shapes the fixtures reproduce. The fixtures are built from Ghost's source
  files with nodemailer; only a run of the real image proves them.
- That the real spool accepts the `SENDER_ADDRESS` sender before a key. The test copies the spool's rule rather than importing it.
- The MySQL driver and the real database login (not built; see above).
- Mailgun over the real network: not probed from an app host.
- Memory limit and throughput.
- `pnpm-lock.yaml` is not committed. The CI refresh job must create it for this new workspace package before the Docker build can
  run `pnpm install --frozen-lockfile`.

## Not this service's

- render-core: the compose change that makes this service Ghost's SMTP host, and the environment it renders.
- The database login: the narrower login and its two column grants.
- Any workflow file, and the test on the real image.
- Any DNS or public name.
