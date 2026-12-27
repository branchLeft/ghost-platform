# mail-collector

The drain worker (LLD-6, HLD §02/§03): holds a drain connection into every
host the tenant/demo descriptor names, delivers each drained message over
authenticated SMTP submission, and acks it back. See
`ghost-platform-docs/19-try-it-now-design/06-mail-delivery.html`.

## Environment

| Variable                                                                        | Required                                                           | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                          | no (default `8080`)                                                | This process's own `/healthz` port.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `COLLECTOR_DESCRIPTOR_DIR`                                                      | yes                                                                | Directory of tenant/demo descriptor JSON files — the only source of the drain list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `COLLECTOR_DESCRIPTOR_REFRESH_MS`                                               | no (default `5000`)                                                | How often the descriptor directory is re-read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `COLLECTOR_DESCRIPTOR_MAX_STALENESS_MS`                                         | no (default `60000`)                                               | Past this age, the drain list is treated as empty rather than as its last good read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `COLLECTOR_DEMO_MAIL_DOMAIN`                                                    | for a demo host                                                    | The platform's shared demo mail domain: the one domain a demo host's header From may carry (a demo descriptor holds a local part only). Unset, the mail of every demo host is held, unsent and unacked, and the collector logs `demo_mail_domain_not_set` at start-up. See the header From scope section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `COLLECTOR_DEMO_SLOT_TRANSACTIONAL_CEILING`                                     | no (default `20`)                                                  | A demo slot's own ceiling for sign-in (transactional) mail, in messages per window, when its descriptor's `mail.ceiling` names none. A positive whole number: anything else refuses start-up. Counted apart from newsletters. See Demo mail containment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `COLLECTOR_DEMO_SLOT_BULK_CEILING`                                              | no (default `20`)                                                  | The same for newsletter (bulk) mail: a demo slot's own ceiling when its descriptor's `mail.ceiling` names none. A positive whole number. Counted apart from sign-in mail.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `COLLECTOR_DEMO_ESTATE_TRANSACTIONAL_CEILING`                                   | no (default `100`)                                                 | The hard cap every demo slot shares for sign-in (transactional) mail, in messages per window. A positive whole number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COLLECTOR_DEMO_ESTATE_BULK_CEILING`                                            | no (default `100`)                                                 | The hard cap every demo slot shares for newsletter (bulk) mail, in messages per window. A positive whole number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `COLLECTOR_DEMO_CEILING_WINDOW_MS`                                              | no (default `86400000`, one day)                                   | The rolling window every demo ceiling counts in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `COLLECTOR_DEMO_CEILING_STATE_PATH`                                             | no (beside `COLLECTOR_DEDUPE_STATE_PATH`, as `demo-ceilings.json`) | File the counted places are kept in, so a restart does not hand every demo slot a fresh ceiling. With neither this nor the dedupe path set, a restart forgets them and the collector logs `demo_ceilings_not_persistent` at start-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `COLLECTOR_SHIM_PORT`                                                           | no (default `8080`)                                                | The HTTP port every host's mailgun-shim listens on for its drain surface — a deployment convention, combined with the descriptor's own `appHostIp`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `COLLECTOR_DRAIN_TOKEN`                                                         | yes, unless `COLLECTOR_DRAIN_TOKEN_DIR` is set                     | The drain endpoint's shared bearer credential. Sent to a demo host with no token file, and to every host when no token directory is set. Never sent to a host that holds many sites.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `COLLECTOR_DRAIN_TOKEN_DIR`                                                     | no (off)                                                           | Directory holding one drain-token file per host, named exactly as the host's slug in its descriptor. Read on each drain call, so a new file needs no restart. The file holds the host's token and at most one trailing newline. A file that is there but empty, too long, malformed, not a regular file or unreadable holds that host (it is not drained, and its slug and a fixed reason are logged); the shared token is never used in its place. A host with no file is held, except a demo host, which uses `COLLECTOR_DRAIN_TOKEN`. A slug that is not plain (lower-case letters, digits and hyphens, as descriptors are held to) is refused before any path is built.                                                                                                            |
| `COLLECTOR_DRAIN_TIMEOUT_MS`                                                    | no (default `40000`)                                               | Client-side timeout for one `GET /drain` call. Must exceed the target shim's own `SHIM_DRAIN_HOLD_MS`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COLLECTOR_DRAIN_RETRY_BACKOFF_MS`                                              | no (default `2000`)                                                | Backoff after a failed drain/ack call to one host before retrying it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `COLLECTOR_EMPTY_POLL_BACKOFF_MS`                                               | no (default `250`)                                                 | Backoff after a `GET /drain` that answered with zero messages, before polling that host again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `COLLECTOR_MESSAGES_PER_HOUR`                                                   | no (default `50`)                                                  | The estate-wide send-rate ceiling. The shim keeps its own per-spool bucket.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `COLLECTOR_THROTTLE_CONFIG_PATH`                                                | no                                                                 | Optional live-reloadable override file, `{"messagesPerHour": N}`. This is the bulk lane's ceiling.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `COLLECTOR_LOGIN_MESSAGES_PER_HOUR`                                             | no (default `3600`)                                                | The login (transactional) lane's own ceiling. Login mail never spends bulk tokens.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `COLLECTOR_BULK_RAMP_PATH`                                                      | no (off)                                                           | Optional live-reloadable bulk ramp file. Unset, bulk runs at the bulk ceiling alone. See the bulk lanes section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `COLLECTOR_DEDUPE_TTL_MS`                                                       | no (default `3600000`)                                             | How long a submitted message id is remembered, to recognise a re-offer caused by a lost ack.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `COLLECTOR_DEDUPE_STATE_PATH`                                                   | no (off)                                                           | File, on a volume that outlives the container and is writable by the `node` user, the submitted ids are kept in. Unset, the ids live in memory only: a restart forgets them and the collector logs `dedupe_not_persistent` at start-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `COLLECTOR_BULK_DEFERRAL_STATE_PATH`                                            | no (beside `COLLECTOR_DEDUPE_STATE_PATH`, as `bulk-deferral.json`) | File the bulk deferral hold is kept in, so a restart during the hold does not forget it. With neither this nor the dedupe path set, the hold is memory-only. A missing file is no hold; a file that cannot be trusted starts a fresh hold.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `COLLECTOR_SMTP_HOST` / `_PORT` / `_USER` / `_PASS`                             | yes / no (`587`) / yes / yes                                       | mx1's authenticated SMTP submission endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `COLLECTOR_SMTP_SECURE`                                                         | no (default `false`)                                               | `true` for implicit TLS.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `COLLECTOR_SWEEGO_SMTP_HOST`                                                    | no (off)                                                           | The Sweego relay host (`SWEEGO_RELAY_HOST`). Setting it turns the Sweego client on; the settings below are then required where marked, and set without it they fail start-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `COLLECTOR_SWEEGO_SMTP_PORT` / `_SECURE`                                        | no (`587` / `false`)                                               | The relay port (`SWEEGO_RELAY_PORT`) and whether it is implicit TLS. With `_SECURE` false the client requires STARTTLS before it sends the credential.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COLLECTOR_SWEEGO_SMTP_USER`                                                    | with the host                                                      | The relay login name (`SWEEGO_RELAY_USER`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `COLLECTOR_SWEEGO_SMTP_PASS_FILE`                                               | with the host                                                      | Path of the root-readable file on ops1 that holds the relay credential, and nothing else but an optional trailing newline. The value is never an environment variable: `COLLECTOR_SWEEGO_SMTP_PASS` is refused at start-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `COLLECTOR_SWEEGO_MESSAGES_PER_HOUR`                                            | with the host                                                      | Sweego's own send-rate ceiling (`SWEEGO_MESSAGES_PER_HOUR`), separate from `COLLECTOR_MESSAGES_PER_HOUR`. No default: the plan sets it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `COLLECTOR_SWEEGO_THROTTLE_CONFIG_PATH`                                         | no                                                                 | Optional live-reloadable override, `{"messagesPerHour": N}`, for the Sweego ceiling only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `COLLECTOR_SWEEGO_SMTP_TIMEOUT_MS`                                              | no (default `20000`)                                               | Bounds connecting, the greeting and every wait on the relay, so a down relay fails fast.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `COLLECTOR_SWEEGO_ACCOUNT_CAP`                                                  | to use Sweego                                                      | Messages per UTC calendar month across every tenant together, held inside the Sweego plan (`SWEEGO_ACCOUNT_CAP`). A positive integer; no default. Unset, Sweego is treated as not configured: the collector logs `sweego_not_configured` and every message goes through mx1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `COLLECTOR_SWEEGO_USAGE_STATE_PATH`                                             | to use Sweego                                                      | File, on a volume that outlives the container and is writable by the `node` user, the monthly counters are kept in (`SWEEGO_USAGE_STATE_PATH`). Unset, Sweego is treated as not configured, the same as an unset cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `COLLECTOR_SWEEGO_NEWSLETTER_CAP`                                               | no (off)                                                           | Messages per UTC month at which every Sweego tenant's newsletters move to mx1 while sign-in links stay on Sweego until the account cap (`SWEEGO_NEWSLETTER_CAP`). A positive integer strictly below `COLLECTOR_SWEEGO_ACCOUNT_CAP`; anything else, or a value with no account cap, is refused at start-up. Unset, there is no separate threshold.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `COLLECTOR_SWEEGO_SUSPENSION_STATE_PATH`                                        | no (beside the usage file)                                         | File the suspension latch is kept in (`sweego-suspension.json` in the usage file's directory by default). See the sweegoSuspension section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `COLLECTOR_SWEEGO_SUSPEND_FILE_PATH`                                            | no (beside the suspension file)                                    | A file the owner creates to switch Sweego off for as long as it exists (`sweego-suspend` in the suspension file's directory by default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `COLLECTOR_PIN_STATE_DIR`                                                       | no (off)                                                           | Directory, on a volume that outlives the container and is writable by the `node` user, the per-message target pins are kept in. Unset, a restart forgets them and the collector logs `pins_not_persistent` at start-up, so the rollout must set it before Sweego is enabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `COLLECTOR_STATE_WITNESS_DIR`                                                   | no (off)                                                           | Directory, on a volume that outlives the container, writable by the `node` user and on a **different mount** from the dedupe, pin and usage state, the state witnesses are kept in. The collector refuses to start with it on the same mount as any of them. A state volume replaced by an empty one then reads as lost, not as a first run. Unset, the collector logs `state_witness_not_configured`. See the state witness section.                                                                                                                                                                                                                                                                                                                                                  |
| `COLLECTOR_PIN_TTL_MS`                                                          | no (default `3024000000`, 35 days)                                 | How long a pin is remembered, counted from the attempt that made it. It must outlast the longest hold at the Sweego account cap (31 days, the longest UTC month, `MAX_CAP_HOLD_MS` in `sweegoUsage.ts`), so the default adds four days. A value below 31 days (`2678400000`) is refused at start-up. The shim re-offers an unacked row every `SHIM_DRAIN_LEASE_SECONDS` (30 s; `services/mailgun-shim/src/config.ts`) with no attempt cap and no maximum age, and the drain contract sets none, so this TTL is the only time bound on a held pinned message.                                                                                                                                                                                                                           |
| `COLLECTOR_HEARTBEAT_URL`                                                       | yes                                                                | The estate's dead-man's-switch URL (Healthchecks.io, or the local instance standing in for it in proof). Pinged only once **every** descriptor-named host has completed a successful cycle since the last ping — never on a timer of this process's own, which would keep firing while one host is wedged. An empty poll (zero mail) counts as a success; a drain failure or a wedged host against any one target withholds that target's report and silences the whole switch until it recovers. With zero live targets, the switch withholds every ping by the same rule — deliberately: "zero hosts pages me". Suppressed while `COLLECTOR_HEARTBEAT_FAILURE_THRESHOLD` consecutive deliveries have failed.                                                                         |
| `COLLECTOR_HEARTBEAT_FAILURE_THRESHOLD`                                         | no (default `5`)                                                   | Consecutive delivery (SMTP submission) failures that suppress the heartbeat ping — a collector whose loop keeps turning over but cannot submit anything must go silent too. Resets on the next successful delivery.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `COLLECTOR_OUTCOMES_MESSAGE_ID_KEY`                                             | yes, when the outcome path is on                                   | A secret of at least 32 characters (for example 64 hex characters from `openssl rand -hex 32`). Each outgoing Message-ID is signed with it (HMAC-SHA-256, bound to the message, generation, spool and recipient), and a notification is acted on only if the Message-ID it quotes verifies for the recipient it names. Must be set together with `COLLECTOR_OUTCOMES_RETURN_PATH` and `COLLECTOR_OUTCOMES_DSN_DIR` (with the lane return paths set, with `COLLECTOR_OUTCOMES_DSN_DIR` alone, as the return path is not set then), or startup fails. Never logged. **Nothing provisions it yet:** a deploy step must add it to the collector's secret environment before the outcome path is switched on, and rotating it makes bounces for messages sent under the old key unreadable. |
| `COLLECTOR_OUTCOMES_RETURN_PATHS` | no (off) | Opt-in outcome path, without lane return paths. A comma-separated list of `domain=address` pairs: the envelope sender (return path) mx1 sends delivery status notifications to, for each checked domain. See Outcomes carried back. Must be set together with `COLLECTOR_OUTCOMES_DSN_DIR` and `COLLECTOR_OUTCOMES_MESSAGE_ID_KEY`, or startup fails; a malformed pair, a domain listed twice, or an address not exactly one mailbox in its own domain also fails, naming the domain. Refused beside the two `COLLECTOR_MX1_*_RETURN_PATH` settings: with those set they are the envelope sender, and two settings may not name the same thing. With the outcome variables unset, submissions and the drain loop are exactly as before. |
| `COLLECTOR_OUTCOMES_RETURN_PATH`                                                | no (off)                                                           | Opt-in outcome path, without lane return paths. The envelope sender (return path) mx1 sends delivery status notifications to. Must be set together with `COLLECTOR_OUTCOMES_DSN_DIR` and `COLLECTOR_OUTCOMES_MESSAGE_ID_KEY`, or startup fails. Refused beside the two `COLLECTOR_MX1_*_RETURN_PATH` settings: with those set they are the envelope sender, and two settings may not name the same thing. With the outcome variables unset, submissions and the drain loop are exactly as before.                                                                                                                                                                                                                                                                                      |
| `COLLECTOR_OUTCOMES_BULK_RETURN_PATH`                                           | removed                                                            | Replaced by the lane return paths below. Setting it is refused at start-up, so a stale value cannot go on routing bulk mail silently.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `COLLECTOR_MX1_TX_RETURN_PATH`                                                  | no (off)                                                           | Envelope sender of every sign-in message submitted to mx1, demo or not (the transactional lane). A plain address on a different domain from `COLLECTOR_MX1_NL_RETURN_PATH`. Set together with it, or neither. See Lane return paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `COLLECTOR_MX1_NL_RETURN_PATH`                                                  | no (off)                                                           | Envelope sender of every newsletter submitted to mx1 (the newsletter lane). A plain address on a different domain from `COLLECTOR_MX1_TX_RETURN_PATH`. Set together with it, or neither. The mailboxes, DNS and the credential's sender scope for both domains are set up on the mail host before these are set.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `COLLECTOR_IP2_STATE_PATH`                                                      | no (off)                                                           | The operator-written state file of the second sending IP's newsletter lane: `{ "stage": 1, "held": false, "destinationHolds": [] }`. Set, every mx1 message on the newsletter lane takes a place under the day's caps first. Needs both lane return paths, and `COLLECTOR_IP2_COUNTER_PATH`: start-up refuses without them. Unset, nothing is capped here. See the IP2 newsletter lane section.                                                                                                                                                                                                                                                                                                                                                                                        |
| `COLLECTOR_IP2_COUNTER_PATH`                                                    | with the state path                                                | File, on a volume that outlives the container and is writable by the `node` user, the day's count is kept in, a different file from the state file. Set without the state path it fails start-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `COLLECTOR_OUTCOMES_DSN_DIR`                                                    | no (off)                                                           | Directory the notifications arrive in, one `.eml` file each. Handled files move to `processed/` beside them, never deleted. With the lane return paths set it and `COLLECTOR_OUTCOMES_MESSAGE_ID_KEY` turn the outcome path on; otherwise it needs `COLLECTOR_OUTCOMES_RETURN_PATH` and the key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `COLLECTOR_OUTCOMES_POLL_MS`                                                    | no (default `30000`)                                               | How often the directory is read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `COLLECTOR_COMPLAINTS_URL`                                                      | no (off)                                                           | The Sweego complaint receiver's private drain address, e.g. `http://RECEIVER_PRIVATE_ADDRESS:PORT` (`WEBHOOK_DRAIN_HOST`/`PORT` there). We dial it; it never dials us. `http` or `https`, no credentials. Set together with `COLLECTOR_COMPLAINTS_TOKEN_FILE` and `COLLECTOR_SENT_JOURNAL_PATH`, and only with `COLLECTOR_SWEEGO_SMTP_HOST`, or start-up fails. See the Sweego complaints section.                                                                                                                                                                                                                                                                                                                                                                                     |
| `COLLECTOR_COMPLAINTS_TOKEN_FILE`                                               | with the URL                                                       | Path of the file holding the receiver's drain bearer token (`WEBHOOK_DRAIN_TOKEN_FILE` there), and nothing else but an optional trailing newline. Read for each call, so a rotation needs no restart. The value is never an environment variable: `COLLECTOR_COMPLAINTS_TOKEN` is refused. **The drain port speaks plain HTTP: the firewall rule limiting it to this host must be in place before the token is placed here.**                                                                                                                                                                                                                                                                                                                                                          |
| `COLLECTOR_SENT_JOURNAL_PATH`                                                   | with the URL                                                       | File, on a volume that outlives the container and is writable by the `node` user, the sent-id journal is kept in. Holds a message id, its generation and its spool id for each Sweego attempt: no address, subject or body.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `COLLECTOR_SENT_JOURNAL_TTL_MS`                                                 | no (default `3024000000`, 35 days)                                 | How long after a send a complaint can still be placed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COLLECTOR_COMPLAINTS_OUTCOME_HEADER`                                           | no (default `x-branchleft-outcome`)                                | Name of the header every Sweego message carries with its correlation value. The receiver's `WEBHOOK_OUTCOME_HEADER` must be the same, or nothing matches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `COLLECTOR_COMPLAINTS_POLL_MS`                                                  | no (default `30000`)                                               | Wait between passes over the receiver's queue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `COLLECTOR_COMPLAINTS_RETRY_BACKOFF_MS` / `COLLECTOR_COMPLAINTS_MAX_BACKOFF_MS` | no (`5000` / `300000`)                                             | Wait after a failed pass, doubling on each failure in a row up to the ceiling.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `COLLECTOR_COMPLAINTS_TIMEOUT_MS`                                               | no (default `10000`)                                               | Timeout for one call to the receiver.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `COLLECTOR_COMPLAINTS_PER_TENANT_PER_HOUR`                                      | no (default `50`)                                                  | The most complaints reported to one tenant's spool in a rolling hour. The rest are dropped, counted (`capped`) and alerted (`complaint_cap_reached`, once per tenant per hour).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `COLLECTOR_COMPLAINTS_GIVE_UP_MS`                                               | no (default `86400000`, one day)                                   | A complaint that cannot be reported this long after the receiver got it (its spool left the descriptor, or never opted in) is given up on (`abandoned`) so it cannot hold the receiver's queue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Design

This file states the mechanics the env vars need plus the source notes
below, which are load-bearing enough to live where they can't drift from the
code that implements them.

`docker-proof/deadmans-switch/run-deadmans-switch-proof.sh` proves
the shared `deadmans-switch/src/heartbeat.ts` against a real local Healthchecks instance rather than
a mock — see its own header comment.

## Lane return paths

mx1's MTA chooses the source IP by the envelope sender's domain, so every
message the collector submits to mx1 carries a lane return path: one function,
`mx1Lane(mailClass)` in `mx1Lane.ts`, names the lane, and it follows the kind of
mail only. Every newsletter takes the newsletter lane (`COLLECTOR_MX1_NL_RETURN_PATH`);
every other message, sign-in links included, demo or not, takes the transactional
lane (`COLLECTOR_MX1_TX_RETURN_PATH`). A trial's sign-in never uses the newsletter
lane's sending IP; the trial ceilings (see Demo mail containment) bound it instead. Sweego submissions are
untouched. No Sweego customer's message reaches mx1, so no mx1 lane applies to one.

The envelope sender is set for every mx1 submission, with the outcome path on
or off: the Message-ID correlation and the DSN request stay tied to the outcome
reader (`COLLECTOR_OUTCOMES_DSN_DIR`), the envelope sender does not. Start-up
refuses: only one of the two set; a value that is not a plain address; both on
one domain (the lanes would silently route one way). With both unset nothing
changes.

## Outcomes carried back to the spool

"Delivered" has to mean the receiving MTA delivered it, not that mx1 accepted
the submission. With `COLLECTOR_OUTCOMES_RETURN_PATHS`,
`COLLECTOR_OUTCOMES_DSN_DIR` and `COLLECTOR_OUTCOMES_MESSAGE_ID_KEY` set, or the
lane return paths, `COLLECTOR_OUTCOMES_DSN_DIR` and
`COLLECTOR_OUTCOMES_MESSAGE_ID_KEY` (off otherwise), the collector:

1. submits each message with a Message-ID that encodes the message id, its claim
   generation and its spool, plus a MAC over those and the recipient
   (`outcomeId.ts`, under the reserved `.invalid` TLD),
   an envelope sender of the return path for the message's checked domain (the
   lane return path when those are set), and a DSN request for success, failure
   and delay. A message whose checked domain has no row keeps the From address as
   its envelope sender and gets no notice request and no signed Message-ID: a notice
   would go to the sender's own address and fill a reader's inbox with reports.
   Nothing about an in-flight message is held in memory, so a restart loses nothing;
2. acks as before. At this point the spool holds the message as `sent`
   (accepted), and no `delivered` event exists;
3. reads delivery status notifications from the directory (`dsnMailbox.ts`),
   reads the RFC 3464 report as MIME (`dsn.ts`, with the shared `mimeParts.ts`): each
   part is decoded by its Content-Transfer-Encoding (7bit, 8bit, binary,
   quoted-printable or base64; any other encoding makes the report unreadable), and
   the original Message-ID is taken from the decoded original's top headers only. It
   reports the outcome to the spool the
   Message-ID names, over the same authenticated connection
   (`POST /drain/outcomes`, `outcomeRunner.ts`).

`COLLECTOR_OUTCOMES_RETURN_PATHS` lists one row per domain. A row serves its own
domain and any real subdomain of it, and the longest matching row wins; a look-alike
(`evilsites.example` against `sites.example`) matches nothing. The domain is the one
the header From check accepted, never a value read again from the message:

| Checked domain | Envelope sender (row) |
| --- | --- |
| a trial domain, for example `trials.example` | `outcomes@trials.example` |
| the sites domain, for example `sites.example` (any site under it) | `outcomes@sites.example` |
| any other domain | the From address stays the envelope sender; no notice is requested and no Message-ID is signed |

A notification is acted on only if the original Message-ID it quotes carries a MAC
that verifies, with `COLLECTOR_OUTCOMES_MESSAGE_ID_KEY`, for one of the recipients the
report names (`Original-Recipient` or `Final-Recipient`). That is what stops a
forged bounce: anyone can mail the return path, and mx1 stamps what they send like
any other mail, so a header check cannot tell a forgery from a genuine bounce; only a
holder of the key can make an id that verifies. A notice quoting an unsigned id, a
guessed, truncated or altered MAC, an id signed for another recipient, or no
recipient at all is retired unread with the log reason `unauthenticated` and never
reported. What remains: whoever holds a genuine id, which is the recipient or anyone who
sees the delivered message's headers, can forge a bounce for that one message and
that one recipient. They cannot choose another recipient, message or generation. A notice quoting an id
sent before the key was set cannot verify, so turn the outcome path on before
mail you want outcomes for is sent. The Authentication-Results check of the
feedback-loop reader (`src/arf/README.md`) is not applied here: it would add
nothing against a sender mx1 stamps, and a bounce mx1 generates itself may carry no stamp.

Only `Action: delivered` with a `2.x.x` status is delivered. `relayed` and
`expanded` hand the message to a system that will not report back, so they yield
no outcome. `failed` is permanent only with an explicit `5.x.x` status, so a malformed
notice can never suppress an address; `failed` with `4.x.x` and `delayed` are
temporary; any other status yields no outcome. A notice the spool calls `unknown` (usually because it arrived before the ack) is kept and retried, and only retired as unplaceable after an hour. A notification is otherwise retired only after the spool answered for it, so an
unreachable spool, or one that has not opted in (404), keeps it for the next
pass. A notification for a spool the descriptor no longer names is left, never
sent to a guessed address. How notifications get into the directory, and whether
mx1 honours the DSN request at all, is the mx1-side half.

A feedback-loop complaint (an RFC 5965 abuse report) arriving in the same
directory can be read as a `complained` outcome by an opt-in reader that is off
by default: see [src/arf/README.md](src/arf/README.md).

## Demo mail containment

A demo slot sends real mail as an accepted risk, so the design owes
containment rather than prevention (LLD-6 section 05). The visitor is an
administrator in the slot's Ghost, so none of it is left to the slot or its
host: it is enforced here, on the draining side, where a compromised demo host
cannot lift it. `demoContainment.ts` decides each drained demo message, after
the header From check and before any target sees it:

1. **The sender is the slot's own.** The From the message leaves with is the
   descriptor's `mail.identity.localPart` on the demo mail domain, whatever
   the slot's Ghost asked for. A From outside the demo domain is still refused
   by the header From check. A slot with no well-formed local part, or no demo
   mail domain configured, has its mail held, unsent and unacked.
2. **The recipient is in the verified-address record.** The record is an
   interface (`VerifiedRecipients`). Today it is the descriptor's `ownerEmail`,
   the prospect's own claimed address and nothing else: compared exactly after
   lower-casing, so a plus-tagged variant, a list or a display name never
   matches. A slot whose descriptor carries no usable `ownerEmail` has no
   verified recipient. A refused recipient is acked, never sent, and reported
   to its spool as a permanent failure (the existing outcome route), so Ghost
   shows it instead of the message vanishing. It takes no place under a ceiling.
3. **Two ceilings, counted per mail class** (`demoCeilings.ts`). Per slot: the
   descriptor's `mail.ceiling`, or `COLLECTOR_DEMO_SLOT_TRANSACTIONAL_CEILING` /
   `COLLECTOR_DEMO_SLOT_BULK_CEILING` when it names none. Per estate:
   `COLLECTOR_DEMO_ESTATE_TRANSACTIONAL_CEILING` /
   `COLLECTOR_DEMO_ESTATE_BULK_CEILING`, shared by every demo slot. Sign-in
   mail (transactional, no email id) and newsletters (bulk, an email id) each
   have their own count at both levels, so a campaign that fills the newsletter
   ceiling stops no sign-in link and sign-in traffic never spends a newsletter
   place. A descriptor's `mail.ceiling` applies to each class on its own. All
   count messages in a rolling window and are keyed on the slot's
   descriptor slug, never on a client address, so there is no address-keyed
   path to reach over IPv6. One slot filling its ceiling stops no other slot;
   the estate ceiling of a class stops every slot's mail of that class. A
   message that finds a ceiling full is
   acked, never sent, and reported to its spool as a temporary failure, so the
   owner's own address is never suppressed for it. A message id that already
   holds a place of its class takes no second one, so a re-offer after a lost
   ack or an mx1 failure never spends the ceiling twice. A counted place
   written before places had a class is counted against both classes until it
   leaves the window.

A demo's mail is held, never sent, when the loop is built without the
containment. Logs name a reason and a message id only: no address, subject or
domain. A tenant's mail is untouched by all of it.

## Source notes

One section per symbol whose source comment was trimmed to a pointer here.

### collectorLoop createCollectorRuntime

Runs one drain-and-deliver loop per host the descriptor currently names,
and reconciles that set of loops every `descriptorRefreshMs` against
whatever the descriptor now says — adding a loop for a host that just
appeared, and retiring one for a host that dropped out or expired. A host
absent from the descriptor at construction time, or removed from it later,
never gets a loop at all: this is the mechanism behind LLD-6 §09's
load-bearing property, that a host not in the drain list is a host whose
mail is never collected, however reachable it stays on the network.

`deps.throttle` and `deps.health` are each shared across every target loop
this function starts — one instance, passed once, never constructed
per-target. That sharing is what makes the throttle an estate-wide ceiling
rather than N independent per-host ones, and what lets `health` reflect
the collector's submission health as a whole rather than one host's
routine outage.

### dedupe SubmittedTracker

Named `submitted`, not `delivered` — LLD-6 M5 (load-bearing): delivered
must come from mx1's delivery outcome, not the submission hop, otherwise a
tenant's delivery rate is a submission rate and silent bounces never
surface. What this tracker actually knows, the moment it records
something, is that mx1's SMTP front accepted the DATA command for that
message — nothing about whether mx1 went on to relay it, or whether it
bounced afterwards. The shim's own `ackDrain` doc comment
(`services/mailgun-shim/src/store.ts`) draws the identical line for the
same reason: an ack means the drainer took responsibility for the
message, not that anyone received it. Relaying mx1's real delivery
outcome back through this pipeline is a separately planned mechanism,
deliberately out of this service's own scope: this tracker records
submission to mx1, never delivery.

### dedupe createSubmittedTracker

What turns the shim's documented at-least-once drain (`routes/drain.ts`: a
lease that lapses before an ack is re-offered to this drainer again or to
another one) into exactly-once submission at mx1. A message id is stable
across re-offers (the shim's own contract), so remembering which ids this
process has already handed to mx1 is enough: a re-offer caused by a lost
ack is recognised here and skipped, not resubmitted — only re-acked, to
finally clear it from the shim's queue.

With `COLLECTOR_DEDUPE_STATE_PATH` set, the ids are also written to that file
(temp file, fsync, rename, directory fsync), so the same skip holds across a
restart: the file is read back at start-up and a re-offered id is only
re-acked. An id is written after mx1 accepts the message, never before —
writing first would turn a crash before the SMTP accept into a message that is
skipped and acked without ever being sent, which loses mail. The window that
remains is a crash after mx1 accepts and before the write lands, which can
still produce one duplicate. A state file that cannot be read or written is
logged as `dedupe_state_error` and the in-memory tracker carries on; the
collector does not stop draining over it.

Bounded by a TTL rather than kept forever, so a long-running process does
not accumulate one entry per message ever sent. The TTL only needs to
outlast the window in which a re-offer of the same id can plausibly still
arrive (bounded by the shim's lease length plus however long an ack can
stay lost); the default in `config.ts` is an hour, comfortably past that.
Within that TTL an id is submitted at most once; once its entry expires, a
later re-offer of the same id would be submitted again.

The loop marks each submitted id as awaiting its ack, and such an id is not
swept at the TTL: it stays until the shim has taken it (`markAcked`, after a
successful ack call, which then starts the plain TTL), or for 14 days at the
most. A batch at a low ramp rate takes longer than the TTL (25 messages at 20
per hour is over an hour), and an ack is sent only when the batch ends, so an
id swept at the TTL would be sent again after a failed ack or a restart. The
set of ids awaiting an ack is written to the state file too, so it survives a
restart; a file written before this existed loads with every id treated as
acked. This was chosen over raising the TTL because the longest batch depends
on the shim's batch limit and the lowest ramp rate, neither of which this
service owns.

`sweep(keep)` takes an optional rule naming ids to leave alone however old they
are. The loop passes it for the two Sweego pin trackers, naming each message its
latest offer left held at the account cap, so a pin is never swept while its
message is waiting on the cap (see the pin TTL in the Sweego submission section).
The state-file format is unchanged.

On a normal stop (SIGTERM), the collector finishes the message it is
submitting, starts no other message, and acks the messages it has already
submitted in the current batch. A long poll and a wait for a throttle token
end at once; a message still waiting for its token is not sent, not marked
and not acked, so the shim offers it again. A kill (SIGKILL), or an SMTP server
that does not answer within the stop time, can still send one message per host
twice, and never loses one: a message is marked only after its SMTP server has
accepted it.

An ack the spool does not answer within 10 seconds (`ACK_TIMEOUT_MS`) is given
up and logged as `ack_failed`, so a silent spool holds neither its own loop nor a
stop for longer. The messages it named were sent and stay marked as submitted.
If the spool had not taken the ack, it offers them again when their lease lapses;
the collector logs `resubmission_skipped`, sends nothing, and acks them again.

The one exception: after a restart with the state file missing or never written, the collector does not remember the message and sends it again.

### descriptorTargets DescriptorTargetStore

The drain list this collector's whole design turns on (LLD-6 §09,
load-bearing: a host that is not in it is a host whose mail is never
collected). Built by reading a directory of tenant/demo descriptor JSON
files — the same descriptor every reconciler renders from — never from a
separately maintained host list. A descriptor that expired, that fails
the shape check, or that simply is not on disk here contributes no
target, however reachable its host still is on the network.

`test/unit/descriptorContract.test.ts` runs this reader over the descriptor files render-core commits under `render-core/test/contract`: one per mail route, one with no route and one demo, each held by render-core's own tests to its typed descriptor. The test states what the reader must make of each file, so it fails when render-core renames a field the reader takes, adds a route, or moves the Sweego allowance ceiling.

Mirrors odask's `DescriptorStore`: `targets` keeps answering from the
last good read while a refresh is in flight or fails, but only up to
`maxStalenessMs` — past that, `targets` returns empty rather than
keep-draining a snapshot this service can no longer vouch for.

### descriptorTargets duplicate slug handling

Refuses the whole batch rather than pick a winner: which of two
descriptors naming the same slug is "right" is not this store's call, and
adopting either one silently would look identical to the healthy case
from every caller's point of view. Thrown, not just logged — refuse at
load: `server.ts`'s uncaught startup `await store.refresh()` fails closed
on this rather than booting with an ambiguous host list, while
`collectorLoop.ts`'s periodic refresh already `.catch()`es a rejected
`refresh()` and keeps its last good target list, the same fallback a
directory-read failure gets — a pre-existing, unambiguous set keeps
draining while this is fixed upstream.

### descriptorTargets mail route

Each `DrainTarget` carries `route`, read from the descriptor's optional
`mail.route.primary` (`mx1` or `sweego`); a descriptor that names none means
`mx1`. A `sweego` route also carries `sweegoAllowance`, the tenant's messages
per UTC month through Sweego, and the target carries it too. A route that is
present but not exactly `{ primary: "mx1" }` or `{ primary: "sweego",
sweegoAllowance: <positive integer> }` makes the descriptor malformed, so that
host is not drained, and a demo that names `sweego` is malformed the same way. The shape check is this service's
own, as for the rest of the descriptor, so it mirrors render-core's rule and
does not import it.

A demo target also carries `demo: true`, which the resolver reads (below). With
no Sweego delivery client the drain output is byte-identical whatever `route`
is (`test/unit/routeCarried.test.ts`).

### drainTokens createDrainTokenSource

The one place that decides which bearer token a host's drain calls send
(`GET /drain`, `POST /drain/ack`, `POST /drain/outcomes`). Each call asks it
afresh, so a token file added or changed takes effect with no restart.

The rules, in order: a slug that is not plain is refused before any path is
built; a file for the host is read with `lstat` and `O_NOFOLLOW`, so a link is
refused, and at most 258 bytes are read; a file that is there but unusable
holds the host and is never replaced by the shared token; a sites host (one
whose descriptor names `sitesParent`) never gets the shared token; a demo host
with no file gets the shared token. The thrown error names the host and one
fixed reason, and never a token.

`test/unit/drainTokens.test.ts` and `test/unit/drainClientPerHost.test.ts`
hold these rules.

### header From scope

A documented control of the collector: **a message is submitted only if its
header From names exactly one mailbox, in its host's sending domain** (for a host
that holds many sites, in the one site that signed the message in). Stalwart
checks the envelope sender for the scoped credential on mx1; the collector
checks the header, before any target is chosen, so the one check covers mx1,
Sweego and the fall-back from one to the other (`headerFromScope.ts`, called
first in `submit`). `server.ts` always switches it on (`enforceHeaderFrom`).

- **Scope.** A tenant's sending domain is `mail.identity.domain` in its
  descriptor. A demo descriptor carries no domain, so a demo's is
  `COLLECTOR_DEMO_MAIL_DOMAIN` (the platform's shared demo mail domain). The
  target carries it as `sendingDomain`; there is no second source.
- **Many sites on one host.** A tenant host that holds several sites behind one
  spool names its parent instead: `mail.identity` is exactly
  `{ "kind": "sites", "parent": "<domain>" }`, where the parent is a plain
  hostname with at least one dot (`hosts.example`, say). The target carries it
  as `sitesParent` and no `sendingDomain`. For such a host the scope of each
  message is its credential name: the `domain` field, which is the name the
  authenticated credential belongs to, set by the spool and never by the sender.
  It must be exactly one label directly under the parent (`site-a.hosts.example`).
  Any other credential name (the parent itself, two or more labels under it, a
  look-alike such as `x.hosts.example.evil.example`, an empty or missing name) is
  refused as `credential-out-of-scope`, not held.
- **Registration rule for a sites host.** Each site is registered with one name
  for three things: its credential name, its registered sender domain, and the
  `From` it sends under. That name is `<site>.<parent>`, for example
  `site-a.hosts.example`. Three ways to get it wrong, all final:
  - A credential name of the wrong shape (see above) is refused as
    `credential-out-of-scope`. The collector does not read the From.
  - A credential name of the right shape, but a registered sender domain that is
    a different name: the spool accepts the From, and the collector refuses it
    as `from-out-of-scope`.
  - A wrong `parent` in the descriptor (a typo, or another host's parent) refuses
    the mail of every site on the host as `credential-out-of-scope`. Whatever
    writes the descriptor must take the parent from the same source the sites are
    registered under, and stop when the two differ.
    A refused message is acknowledged, counted under its reason and never sent or
    retried. Correcting the registration later does not send it: the batch keeps
    the name it was queued under. A customer with a domain of its own cannot be
    served from a sites host yet; it needs a host of its own.
- **What the sites check does not cover.** Whoever controls the whole host can
  make its spool sign any site in as any name under the parent, so the check
  limits a sender to the names under the parent, not to the one site that owns
  the mail. The parent is the bound; the check does not go further than that.
- **A tenant with no sending domain is refused, not held.** A tenant descriptor
  whose `mail.identity` is missing, is not `kind: "tenant"`, or names neither a
  domain that is a plain hostname nor a valid `sites` parent is not a drain
  target: the store logs an error
  `descriptor_tenant_identity_missing` (file and slug, each refresh) and the
  host's mail waits at its spool, never offered and never held one message at a
  time. Whatever writes the descriptor on the collector host must therefore
  write `mail.identity` for every tenant; the collector has no second lookup.
  An expired descriptor is skipped before this check, and a demo is not subject
  to it. A demo whose `mail.identity` says `sites` gets no domain and no parent,
  as any wrong kind does.
- **Match.** Exact equality of the domain, after lower-casing, dropping trailing
  dots and converting an internationalised domain to its punycode form (the
  form the SMTP clients send). Never a subdomain or a suffix. The address is read
  by the parser the SMTP clients use to build the header, so the address checked
  is the address sent.
- **Refused as `from-unreadable`** (fail closed): no From, a non-string, a blank
  or over-long value, a control character (a line break would let a second line
  be read as the header), no mailbox, more than one mailbox, group syntax, an
  `@` left in the local part, a space in the local part, an encoded word in the
  address, a domain that is not a hostname, a custom `From`, `Sender`,
  `Return-Path`, `Resent-From` or `Resent-Sender` header, and a custom `To`,
  `Cc`, `Bcc`, `Resent-To`, `Resent-Cc` or `Resent-Bcc` header, which would name
  a recipient nobody checked (the spool forwards none of these, so one here was
  not made by the spool). Both sending clients also give the relay the one
  checked address as the only recipient, whatever the headers say
  (`singleRecipient.ts`). A display name is
  not read: a name that looks like an in-scope address does not make a message
  in scope.
- **Refused as `from-out-of-scope`:** one readable mailbox in any other domain,
  including another tenant's, and on a sites host a From in another site's
  domain or in the parent's own.
- **Refused as `credential-out-of-scope`:** only on a sites host, when the
  message's credential name is not exactly one label under the parent. Its From
  is never read. It ends the same way as any refusal (see below), so a
  wrongly registered site cannot hold up the other sites' mail.
- **A refusal** is permanent: the message is marked in the dedupe tracker, acked
  and never sent or retried, the same ending as a dropped recipient. It is not
  reported to the spool as a failed recipient, because that report suppresses the
  recipient's address and the recipient is not at fault. The spool therefore shows
  the message as accepted. It is counted in the failure counter under its reason.
  The log line (`header_from_refused`) carries the reason and the message id only:
  no host, recipient, subject, domain or address.
- **No scope** (`from-scope-unknown`): a target with no scope at all, a demo with
  no demo mail domain configured (logged once at start-up as
  `demo_mail_domain_not_set`), has its mail held: left unacked, so the spool offers
  it again once the setting is fixed. Nothing is lost and nothing is sent. A held
  message is re-offered every lease, so this is only for a host that can be fixed
  at its descriptor or setting; a sites host never holds a message.
- **What it does not cover.** `Reply-To` is not checked (a reply address outside
  the domain is ordinary). The Sieve check on mx1 and the DMARC policy of the main
  domain are separate, owner-chosen mitigations; this one is in code and does not
  replace them.

### sendingTarget resolveSendingTarget

`resolveSendingTarget(route, context)` is pure and answers `mx1`, `sweego` or
`hold` (leave the message unacked, and it waits: see [Sweego waits](#sweego-waits-sweegowaitsts)).
The loop in `collectorLoop.ts` asks it before each submission and, after a Sweego
failure, asks again with the failure. The hard rules, in the order they apply:

1. After a failure there is no edge: `FALLBACK_EDGES.sweego` is empty, so a
   failed Sweego attempt holds whatever the class or the kind. A login email
   that Sweego does not accept waits and is tried at Sweego again; it is never
   sent through mx1. The table and its one reader (`afterFailure`) are kept so
   that an edge can be re-added in one place; a test fails if one is.
2. A `mx1` route and a demo go to mx1, as before. A Sweego customer's message
   never goes to mx1: once an attempt reached mx1 (`reachedMx1`) it is held,
   because its first attempt may have been taken. `assertNoSweegoAfterMx1` is the
   last guard, and `collectorLoop.ts` refuses to call mx1 for a Sweego customer
   (`sweego_customer_mx1_refused`) even if the resolver were ever to name it.
3. Held, never mx1: Sweego has no client (`sweego_not_configured`), or Sweego is
   suspended. At the account cap one rule holds: a newsletter waits, and a log-in email
   is still sent through Sweego and counted, never through mx1. There is no setting for it.
   A newsletter while the newsletter threshold is reached is held; a sign-in link is not
   held by the threshold.
4. The allowance is only counted (`sweegoUsage`, for the invoice). It never routes
   and never holds a message. `sweegoQuota` unset is read as the cap reached, so
   nothing goes to Sweego until a counter is supplied.
5. Otherwise Sweego, which bypasses the estate throttle and never touches the
   mx1 health counter that gates the heartbeat.

A held Sweego customer's message does not stop the rest of its batch (an mx1
failure still does). Login mail is offered first in each batch. `server.ts`
builds the Sweego client and the counter only when `COLLECTOR_SWEEGO_SMTP_HOST`,
`COLLECTOR_SWEEGO_ACCOUNT_CAP` and `COLLECTOR_SWEEGO_USAGE_STATE_PATH` are all
set; with any one missing a Sweego customer's mail waits, it does not move to mx1.
The pins are kept under `COLLECTOR_PIN_STATE_DIR` when it is set; their TTL is a
placeholder that must outlast the shim's longest retry horizon.

### Sweego waits (sweegoWaits.ts)

A waiting Sweego customer's message is left unacked and tried at Sweego again
after a pause that doubles from 30 seconds up to 15 minutes
(`pauseAfter`). Between tries it is not offered to Sweego at all, so the
shim's re-offer does not cause an attempt. A single email (a log-in link, no email
id) ends as failed one hour after its first wait (`DEFAULT_SINGLE_WAIT_MAX_MS`): a
log-in link is of no use after that. A newsletter ends after 35 days from its first
wait (`DEFAULT_WAIT_MAX_MS`, the pin TTL). The message is then acked, counted
(`expired`), and the spool is told it failed, with the text
`SWEEGO_WAIT_EXPIRED_TEXT_PLACEHOLDER` until the owner approves the words. It is
never re-routed. The check runs at each offer, so a single email ends at the first
offer after its hour: at most about one hour and five minutes after its first wait,
the spool's longest hold for a single email (`holdSecondsAfter` in the shim's `store.ts`).
The wire message carries no creation time, so the hour is counted from the first wait
here, and a restart starts it again.

The gauge is `/healthz`'s `sweegoWaiting`: `count` (Sweego customers' messages
waiting now), `oldestAgeSeconds` and `expired` (since start-up). Counts and
ages only. An alert reads that; the alert itself is shared-infra's.

`/healthz`'s `sweegoAccountCap` gives the account cap as numbers: `reached` (the month's
total has reached `COLLECTOR_SWEEGO_ACCOUNT_CAP`), `sinceEpochSeconds` (when the total first
reached it, or `null`) and `sentAboveCap` (messages the total took past the cap this month).
While the cap holds only log-in mail passes it, so `sentAboveCap` counts log-ins, except a
newsletter reserved before the cap was reached and settled after it. The instant is kept in the
state file, so a restart keeps it; a state file from before it was kept takes the restart as
the instant.

`/metrics` (same port, Prometheus text, no alert in this package) gives the same readings as
four gauges, fixed in number: `mail_collector_sweego_account_cap_reached` (1 or 0),
`mail_collector_sweego_newsletters_waiting` (newsletters only, bulk mail; a log-in is never
counted here), `mail_collector_sweego_newsletters_oldest_wait_seconds` (age of the oldest waiting
newsletter, 0 when none waits) and `mail_collector_sweego_reading_timestamp_seconds` (when the
reading was made, epoch seconds). Names and numbers only. The cap gauge is absent when the
collector does not count Sweego use; the other gauges are present whenever the queue is.

The queue is memory-only. A restart forgets the pauses, the ages and the `expired`
count; unacked mail stays in the spool. So a message that waited across a restart
starts its wait again, and may wait longer than its one hour or 35 days. Keeping it
across restarts needs a state file beside the pins, or a creation time on the wire;
neither is built.

### sweegoDeliveryClient createSweegoDeliveryClient

Authenticated SMTP submission to the Sweego relay, tested against a local fake
relay (`test/helpers/fakeSweegoRelay.ts`), never a real host. The credential is
read from `COLLECTOR_SWEEGO_SMTP_PASS_FILE` for each message and passed to one
transporter that lives for that message alone, so it is held nowhere else: not in
config, not in the client, not in a pooled connection, not in the descriptor, the
spool or a tenant host. The client requires STARTTLS (or implicit TLS) before it
sends the credential; only a test against a fake relay with no TLS turns that off.

Every failure is thrown as a `SweegoSubmissionError` whose message is built from
a reason and the SMTP reply number only. The relay's own text, which can echo an
address, and the underlying error are dropped, so no log line, exception, counter
or metric can carry the credential, a recipient or a subject. A test greps all of
them across every failure the fake relay can produce.

The Sweego throttle (`sweegoThrottle`) is a second `createThrottle`, with its own
rate and its own reload file. Sweego mail draws only on it, mx1 mail only on the
estate throttle. A Sweego client supplied without a throttle is read as not
configured.

### sweegoFailure classifySweegoError

Maps a nodemailer error onto the design's outcomes. Only a definite
non-acceptance is `not-accepted`; it now means only that the mail waits at Sweego, not that it moves to mx1;
anything that may have reached the relay's queue, and anything unplaced, is
`ambiguous` and never falls back, so it cannot duplicate a message.

| Reason               | Kind                 | Cause                                                                        |
| -------------------- | -------------------- | ---------------------------------------------------------------------------- |
| `unreachable`        | `not-accepted`       | Connection refused, DNS failure, TLS or greeting failure, connect timeout    |
| `auth`               | `not-accepted`       | The relay refused the login                                                  |
| `credential`         | `not-accepted`       | The credential file is unreadable or empty                                   |
| `deferred`           | `not-accepted`       | A 4xx at MAIL, RCPT or the DATA command                                      |
| `refused`            | `not-accepted`       | A 5xx at MAIL or the DATA command: refused before any content, nothing taken |
| `recipient-rejected` | `recipient-rejected` | A 5xx at RCPT, or an envelope the client could not form                      |
| `timeout`            | `ambiguous`          | A timeout once the session was past setup                                    |
| `ambiguous`          | `ambiguous`          | A failure at or after DATA, a reset mid-session, anything unplaced           |

`unclassified` is the count label for a failure that no Sweego client classified.
The loop records each failure in `sweegoFailures` (`submissionFailures.ts`), a
counter keyed by reason alone, for the signals that read it.

### collectorLoop Sweego submission

- **The pin.** The first attempt at Sweego writes the message id to
  `sweegoPins` before the attempt is made. A retry then stays on Sweego whatever
  the route or the quota has since become, because the earlier attempt may have
  been taken. If the process holds no Sweego client at that point the message is
  held (`sweego_pinned_unavailable`), never sent to mx1. The login fallback is the
  one exception: its mx1 attempt is pinned in `mx1Pins`, which takes over.
- **The accept.** A Sweego accept marks the dedupe tracker, so a lost ack is only
  re-acked on the next offer and never re-sent.
- **The terminal outcome.** Only a bad address is dropped: a 5xx at RCPT, or an
  envelope the client cannot build. It is marked in the dedupe tracker, acked,
  counted under `recipient-rejected`, and never retried or sent to mx1. Every
  other refusal, a 4xx at any step and a 5xx at MAIL or the DATA command or after
  DATA, is held and retried at Sweego (never mx1, login mail included) under its
  own counted reason. Once the drop is acked, the spool is
  told it failed for good (see [a dropped recipient reported back to the
  spool](#a-dropped-recipient-reported-back-to-the-spool)).
- **An attempt that may have been taken.** When an attempt ends ambiguous
  (a timeout, a failure after DATA, anything unplaced) the id is recorded in
  `sweegoAmbiguous`. A later definite failure for the same message is then read as
  ambiguous too. A bad address is still dropped. The attempt is counted against the tenant allowance and
  the account cap (see `sweegoUsage`), once per message however it ends later.
- **A pinned message and the account cap.** A pinned retry goes to Sweego whatever
  the tenant's allowance or the newsletter threshold says. The account cap holds a pinned
  newsletter: at the cap it is left unacked (`sweego_pinned_held_at_cap`); a pinned log-in
  goes on through Sweego and is counted. While Sweego is suspended every pinned retry is
  left unacked (`sweego_pinned_held_suspended`). It is never sent to a suspended relay and never to
  mx1 (its first attempt may have been taken). A pinned retry of a message that
  already holds a place (an earlier attempt ended ambiguous and was counted, or its
  reserved place was recounted after a crash, see `sweegoUsage`) is the exception:
  its place is already inside the count, so the cap does not hold it and the retry
  reserves nothing more. Any other pinned retry is counted in the same reservation
  as a first attempt. The overshoot past the cap is therefore bounded by the
  messages in flight together, not by the pinned backlog, and a crash does not add
  to it: every reservation is on disk before its send.
- **How long a pinned retry can be held (decision recorded).** A hold at the cap
  ends when the cap is lifted: at 00:00:00 UTC on the first of the next month, or
  sooner if the owner raises the cap (a bigger plan). So the longest a message can
  be held for the cap is the rest of the calendar month, at most 31 days, and the
  held message is sent in the first poll after the boundary. The cap is a spend
  limit, so it wins over delivery: this hold is accepted, not shortened, because
  the only ways to shorten it are to send above the cap or to send through mx1
  something Sweego may already have delivered. The shim re-offers an unacked row
  every `SHIM_DRAIN_LEASE_SECONDS` (30 s by default) with no attempt cap and no
  maximum age, and the drain contract sets none, so nothing cuts a hold short and
  the pin TTL is the only time bound on one. That is why the default
  `COLLECTOR_PIN_TTL_MS` is 35 days (31 plus four) and start-up refuses less than
  31 days, and why the pin sweep never drops the pin of a message held at the
  cap. A test pins the bound: held at 23:59:59.999 UTC on the last day, sent at
  00:00:00.000 on the first; another holds a pinned retry at the cap on day 8
  and shows it stays pinned, uncounted a second time and unsent to mx1.
- **A pin file that cannot be trusted.** The three pin files are written
  atomically, but if one is corrupt or unreadable at start-up its ids are lost.
  The same holds for a file that has vanished (missing though a first save was
  made, see [state markers](#state-markers)).
  The tracker records that (`stateLost`, kept in the file so a restart still knows)
  for one pin TTL. In that time a message on a Sweego route that the shim is
  offering again (`drainCount` above 1) and that no pin remembers is held
  (`pin_state_lost_held`), never sent to mx1 or to a second Sweego attempt: a held
  message waits, a released one can arrive twice. First offers are unaffected.
- **Rollout.** The hand-delivered rollout must set `COLLECTOR_DEDUPE_STATE_PATH`,
  `COLLECTOR_PIN_STATE_DIR` and `COLLECTOR_SWEEGO_USAGE_STATE_PATH` (all three on a
  volume that outlives the container), or that state is memory-only. Without
  `COLLECTOR_PIN_STATE_DIR` a restart forgets every pin and ambiguity record, and
  with them the protection above (the collector logs `pins_not_persistent` at
  start-up); without `COLLECTOR_SWEEGO_USAGE_STATE_PATH` Sweego is not used at all.
  Set all three before Sweego is enabled. `COLLECTOR_PIN_TTL_MS` defaults to 35
  days and start-up refuses less than 31 (see the variable's row). A pin
  sweep, every `dedupeSweepMs`, drops a pin older than the TTL, except one for a
  message the latest offer left held at the account cap
  (`sweego_pinned_held_at_cap`): that pin is kept for as long as the message is
  offered and held. The same bound is the length of the `stateLost` window, so
  after a lost pin file a re-offered Sweego message nothing remembers is held for
  up to 35 days instead of 7. `COLLECTOR_DEDUPE_TTL_MS` is not tied to the pin
  TTL: a dedupe entry only has to outlast a lost ack (and an entry awaiting its ack
  is kept up to 14 days regardless), and a pinned message held at the cap is not
  in dedupe at all.

### sweegoUsage createSweegoUsage

The counter the resolver asks (`SweegoQuota`), and the one place the Sweego
allowance and the account cap are enforced. Example settings, all
placeholders: `COLLECTOR_SWEEGO_ACCOUNT_CAP=SWEEGO_ACCOUNT_CAP`,
`COLLECTOR_SWEEGO_USAGE_STATE_PATH=SWEEGO_USAGE_STATE_PATH`, and in a tenant's
descriptor `mail.route: { primary: "sweego", sweegoAllowance: TENANT_ALLOWANCE }`.

- **What is counted.** Messages Sweego accepted, plus attempts that may have been
  taken, per tenant and in total, by UTC calendar month (`YYYY-MM`, from an
  injectable clock). The loop calls `begin(tenant, message)` before an attempt and
  `settle(true)` after the accept, after the dedupe mark and before the ack. An
  attempt that ends unplaced (a timeout, a failure after DATA) calls `ambiguous()`
  and is counted, because Sweego may have delivered it. Any other end (a definite
  refusal, a bad address) settles `false` and counts nothing. A message counts once
  a month: the file keeps a digest of each message counted at an ambiguous end
  (never the id), and a later accept for it is not counted again. A lost ack is
  re-offered but skipped by the dedupe tracker, so it cannot count twice. A crash
  between the accept and the write undercounts by one (the dedupe mark is made
  first, so the message is not sent twice for it).
- **In flight counts.** The quota questions include attempts begun and not yet
  settled. The loop asks again after the Sweego throttle wait and begins in the
  same tick, so tenants with a message in flight together cannot take the total
  past the cap, and a latch that arrived during a throttle wait is honoured.
- **A reservation is written before the send.** `begin` saves the state file, with
  the place in an `inflight` list, before it returns, and the loop pins the message
  and sends only after that. The save that settles the attempt (the count, or the
  release of a refused attempt) also removes the place from the list, in one write.
  A process that dies between the two leaves the place in the file, and the next
  start counts it as used (`inflight-recounted`, once for each), because the send
  may have been taken; the overshoot a crash can cause is therefore nil, where it
  was the number of sends in the air. A message counted this way holds its place:
  its retry is counted once, not twice. `begin` returns no slot when it cannot
  save (the state is unreadable, vanished or corrupt, or the write fails): the
  loop then logs `sweego_reservation_failed`, pins nothing, sends nothing and
  leaves the message unacked for the next offer, which the resolver reads against
  the latch as it stands.
- **A message that holds its place.** `holdsPlace(messageId)` is true for a message
  counted at an ambiguous end, or recounted after a crash, this month, and false
  while the counters cannot be trusted. For such a pinned message the loop does
  not ask the cap (its place is already inside the total, so the cap would hold a
  message that has already been paid for), and `begin` hands back a slot that
  reserves and counts nothing. The retry cannot take a second place, and it cannot
  be held at cap minus one by its own count.
- **The latch.** A tenant latches on the message that reaches its
  `sweegoAllowance` and stays latched until the month changes, even if the
  allowance is raised meanwhile (a descriptor can be stale; a raise takes effect
  next month). Its sign-in links and its newsletters then go to mx1 through the
  estate (warm-up) throttle, late and not lost. The account cap is the plan's
  ceiling and holds for every class: reaching the total latches every tenant.
  Unlike the tenant latch it is computed from the total, so raising the cap
  (the owner's act, with a bigger plan) lifts it at the next start.
- **The newsletter threshold.** `COLLECTOR_SWEEGO_NEWSLETTER_CAP` is a positive
  integer strictly below the account cap (`loadConfig` and `createSweegoUsage`
  both refuse anything else; with no account cap set there is nothing to sit
  below, so that is refused too). When the total, in-flight places included,
  reaches it, every Sweego tenant's newsletters go to mx1 and sign-in links stay
  on Sweego until the account cap. It is computed from the total like the cap, so
  it clears at the next UTC month and counts as `newsletter-threshold-reached`.
  Unset, there is no separate threshold. A pinned message is not moved by it.
- **Pin beats latch.** A message already pinned to Sweego keeps going there
  after its tenant latched, and is counted. The account cap is stricter for newsletters: a pinned
  newsletter is held at the cap (see the pinned bullet under the Sweego submission
  notes). So a tenant can end a month a few messages over its allowance, but the
  account stays inside the cap except for messages in flight together.
- **Rollover.** Every question reads the month from the clock, so a boundary
  crossed while idle is seen on the next question: counters and latches start
  at zero at 00:00:00 UTC on the first. A clock reading an earlier month than
  the stored counters changes nothing (`clock-behind-state`).
- **State.** One file, rewritten whole and atomically (temp file, fsync, rename)
  on every change; it holds the month, a degraded flag, per-tenant counts and,
  only while any exist, digests of the messages counted at an ambiguous end
  (`ambiguous`) and the places reserved and not yet settled (`inflight`, a list of
  `{ tenant, digest }`, the digest absent when the attempt carried no message id).
  `inflight` is new and optional: a file without it reads as no places in flight,
  and a build from before it ignores it. No message id, address or subject. A marker file beside it is written after the
  first successful save (see [state markers](#state-markers)).
- **Fail closed.** An unreadable or corrupt file (`state-unreadable`,
  `state-corrupt`) means usage is unknown: every tenant is latched and the cap
  is read as reached until the month changes, written down as `degraded` so a
  restart does not forget. A failed write (`state-write-failed`) latches
  everyone until a write succeeds again. A missing file with no marker is a first
  run, not a failure: counters start at zero. A missing file with the marker
  present has vanished (`state-vanished`): a fresh allowance must not follow a
  lost volume, so every send, bulk and login (the account cap holds newsletters
  only), goes to mx1. The latch is written into the file and survives restarts
  and month changes (a file the [state witness](#state-witness) no longer vouches
  for latches the same way, counted as `witness-mismatch`); only the owner clears it, by deleting the marker file
  (`<COLLECTOR_SWEEGO_USAGE_STATE_PATH>.initialised`) and restarting the collector,
  which keeps the counts it has and releases the latch. Unset cap or file path:
  Sweego is not used at all.
- **What it exposes.** `reasons()` counts events by label only (no tenant, no
  address, no subject) and is logged as `sweego_usage` with the reason alone.
  `tenantLatchState()` and `accountState()` are plain functions for the later
  signals to read per-tenant latch state; nothing here builds a label from a
  tenant. `accountState()` also carries `newsletterCap`,
  `newsletterThresholdReached` and `suspended`, the facts the later alert
  signals read; the alert messages themselves are separate work.

### sweegoSuspension createSweegoSuspension

Switches Sweego off for every class. Settings: `COLLECTOR_SWEEGO_SUSPENSION_STATE_PATH`
(default `sweego-suspension.json` beside the usage file) and
`COLLECTOR_SWEEGO_SUSPEND_FILE_PATH` (default `sweego-suspend` beside the
suspension file). Only used when Sweego is.

- **The refusal run.** A Sweego attempt refused as `auth` or `credential` starts a
  run; any Sweego acceptance ends it; no other failure starts, extends or breaks
  it. A refusal arriving 30 minutes or more after the run began latches Sweego
  off, so 29 minutes of refusals do not latch and 30 do. The run is held in
  memory: a restart begins a new one.
- **The owner's file.** While the file named by `COLLECTOR_SWEEGO_SUSPEND_FILE_PATH`
  exists Sweego is off; removing the file lifts it, and it never touches the
  refusal latch. A path that cannot be told apart from present counts as present.
- **What it does.** Every class waits: a Sweego customer's mail is held and never
  goes to mx1 (see [Sweego waits](#sweego-waits-sweegowaitsts)), and `accountState().suspended` is true. A message already pinned to
  Sweego waits unacked (`sweego_pinned_held_suspended`) until the owner clears it,
  as at the account cap: its first attempt may have been taken.
- **The refusal latch is persisted.** It is written to its own state file with the
  same marker and witness as the usage file ([state markers](#state-markers),
  [state witness](#state-witness)), marker first, and survives a restart. A UTC
  month roll never clears it. Only the owner clears it, by deleting
  `<COLLECTOR_SWEEGO_SUSPENSION_STATE_PATH>.initialised` and restarting the
  collector. An unreadable or corrupt file, a vanished file, or a witness that
  disagrees reads as suspended and is written down; a failed write keeps the latch
  in memory and is retried. Reasons are labels only, logged as `sweego_suspension`:
  `suspension-latched`, `suspension-owner-file`, `suspension-cleared`,
  `suspension-state-corrupt`, `suspension-state-unreadable`,
  `suspension-state-vanished`, `suspension-witness-mismatch`,
  `suspension-write-failed`.

### state markers

A state file that is missing is a first run only if it was never written. Each
persistent state file (the dedupe ids, the three pin files, the usage counters, the
suspension latch) has a small marker beside it, `<state file>.initialised`, written once after the
file's first successful save, and after the file, so a crash between the two leaves
a file with no marker and never a marker with no file. At start-up:

| File    | Marker  | Meaning                                                                                                                                                                                                                                       |
| ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| missing | absent  | First run. Clean, counters at zero.                                                                                                                                                                                                           |
| missing | present | Vanished (an unmounted or wiped volume, a deleted file). Lost, as for a corrupt file: the pin trackers hold re-offered Sweego-route messages for one TTL, and the usage counter latches every send to mx1 until the owner deletes the marker. |
| present | absent  | A file from before the marker existed, or the owner cleared the latch. The marker is written.                                                                                                                                                 |
| present | present | Normal.                                                                                                                                                                                                                                       |

A marker that cannot be read (as against known to be absent) counts as present, so
doubt reads as a loss. A marker that cannot be written is a failed write: the usage
counter latches until it can be.

Limit: the marker lives on the same volume as the file. It catches a vanished file,
a deleted file or a state directory emptied in place; it does not catch a whole
volume replaced by a new empty one, because the marker goes with it. With
`COLLECTOR_STATE_WITNESS_DIR` set, the [state witness](#state-witness) catches that too.

### state witness

`COLLECTOR_STATE_WITNESS_DIR` names a directory on a different mount from every
state file the markers guard (the dedupe ids, the three pin files, the usage
counters). It holds one small file per state file, `<name>.<12 hex>.witness`, with
no content that matters. The marker then says whether a witness was written
(`initialised witnessed`; a marker from before reads `initialised`). The witness is
written before the marker, so a marker that promises a witness never exists without
one. At start-up the collector refuses to run if the witness directory shares a mount
with any state file's directory (the mount id from `/proc/self/mountinfo`, so two
volumes on one disk are told apart; the device number where that cannot be read).

| File    | Marker                  | Witness               | Meaning                                                                                                                                                                                                                                                |
| ------- | ----------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| missing | absent                  | absent                | First run. Clean, counters at zero.                                                                                                                                                                                                                    |
| missing | absent                  | present or unreadable | The state volume was replaced by an empty one. Lost: the usage counter latches every send to mx1 (`witness-mismatch`), the pin trackers hold re-offered Sweego-route messages for one TTL. The marker and witness are written again with the new file. |
| missing | present                 | any                   | Vanished, as above (`state-vanished`).                                                                                                                                                                                                                 |
| present | `initialised witnessed` | absent                | The witness was removed, replaced, or is no longer configured. Lost, as above.                                                                                                                                                                         |
| present | `initialised` or absent | any                   | A file from before the marker or witness existed. The missing parts are written.                                                                                                                                                                       |
| present | `initialised witnessed` | present               | Normal.                                                                                                                                                                                                                                                |

To clear a false alarm (a witness directory deliberately recreated, a state volume
deliberately restored): fix the mounts, delete the usage marker
(`<COLLECTOR_SWEEGO_USAGE_STATE_PATH>.initialised`) and restart the collector. The counts it
holds are kept, the latch is released, and the marker and witness are written again. The
pin trackers need nothing: their loss clears itself after `COLLECTOR_PIN_TTL_MS`. A genuinely
new install, with nothing in either place, starts at zero.

Limits: the witness records that a file was written, not what was in it, so a volume
restored from an old copy (marker and witness both present) is not caught. Unset, only
the markers guard the files and the collector logs `state_witness_not_configured`.

### Sweego complaints pulled from the receiver

A recipient's complaint about a Sweego message reaches the Sweego complaint
receiver (`services/sweego-webhook-receiver`) as a signed webhook. The receiver
never dials out and cannot tell a complaint about our mail from one a holder of
its secret invented, so the collector, which alone knows what it sent, does.

- **Sent-id journal (`sentJournal.ts`).** Before each attempt at Sweego the
  collector writes down the message id, its claim generation and the spool it
  was drained from, in an append-only, fsynced file (`COLLECTOR_SENT_JOURNAL_PATH`).
  It is written before the attempt, as the pin is: an attempt that times out may
  still have been taken. A journal that cannot keep an entry (full, or file
  unwritable) is logged (`sent_journal_not_recorded`) and the message is sent
  anyway; a complaint about it will then not match. It is a separate record from
  the poll-state journal in `src/sweegoOutcomes`, which is memory-only and not
  wired to anything.
- **The correlation header.** Every Sweego message carries
  `COLLECTOR_COMPLAINTS_OUTCOME_HEADER: <message id>.<generation>`. Any header of that
  name the message already had is removed first, so a message's author cannot
  name another message.
- **One pass (`complaints/complaintPuller.ts`).** `GET /drain` on the receiver
  with the bearer token read from its file; for each record: an outcome id the
  journal does not hold is dropped and counted (`unmatched`), a repeat is dropped
  (`duplicates`), a tenant over its hourly cap is dropped and alerted (`capped`),
  and the rest are reported to the spool the **journal** names, never one the
  complaint names, as `{ id, drainCount, outcome: "complained" }` on
  `POST /drain/outcomes`, the route the mx1 outcome path and the dropped-recipient
  report already use. The spool answering `unknown` ends it (`unknown`): a
  complaint arrives long after the send and its ack, so it will not be learnt later.
- **Ack after handling.** `POST /drain/ack` goes through the last complaint of the
  unbroken run, from the front, that is handled (reported, or dropped for one of the
  reasons above). A complaint whose report failed is not acknowledged and nor is
  anything after it; those after it that were handled are remembered, so the retry
  neither reports nor counts them twice. A lost ack is only repeated.
- **Backoff.** A failed pull, report or ack doubles the wait from
  `COLLECTOR_COMPLAINTS_RETRY_BACKOFF_MS` up to `COLLECTOR_COMPLAINTS_MAX_BACKOFF_MS`;
  a clean pass resets it. A full, acknowledged page is followed at once by another.
  Nothing is lost while the receiver is down: its queue is only released by an ack.
- **Give up.** A complaint older than `COLLECTOR_COMPLAINTS_GIVE_UP_MS` that still
  cannot be reported is dropped and counted (`abandoned`).
- **Counters** (`puller.counts()`): pulled, reported, unmatched, duplicates, capped,
  unknown, abandoned, and pull, report and ack failures. Log lines carry a sequence
  number, a spool id and an error class; never an outcome id, token or address.

The spool serves the route only when opted in (`SHIM_DRAIN_OUTCOMES=true`) and must
accept a `complained` outcome: until it does, every report answers 404, is retried
with backoff and is given up on after a day.

Known gaps and unproven points: the hourly cap and the remembered-repeats set are
in memory, so a restart resets them (the spool's own `alreadyHandled` still stops a
second event); a volume replaced by an empty one empties the journal and every
complaint is then dropped as `unmatched`; whether Sweego echoes our custom header in
its complaint payload (rather than only its own `swg_uid`) is unproven, and if it does
not, every complaint is dropped as `unmatched` and counted, never reported.
Records are read one page (500) at a time from the front of the receiver's queue,
so more than 500 complaints held behind one unreportable spool wait for it or for the
give-up age.

### a dropped recipient reported back to the spool

A recipient Sweego refuses for good is acked and dropped, so the spool would
otherwise show the message as accepted and never suppress the address. The
collector therefore tells the spool, over its existing outcome route
(`POST /drain/outcomes`, the same one the mx1 outcome path uses): a `failed`
outcome of severity `permanent`, which the spool records as a failed event and
adds the address to its bounce suppressions. No change to the spool is needed.

- It follows the ack, because the spool takes an outcome only for a message it has
  already marked sent. A drop whose ack is lost is reported with the generation of
  the re-offer that finally acks it.
- The text sent is fixed and names no address, subject or body.
- The spool serves the route only when opted in (`SHIM_DRAIN_OUTCOMES=true`). A
  spool that has not opted in answers 404: the failure is logged
  (`dropped_outcome_report_failed`) and tried again every five minutes, then given
  up on after a day (`dropped_outcome_abandoned`). The message itself is already
  acked and dropped either way.
- An `unknown` answer (the spool has not caught up with the ack) is kept and tried
  again. At most a thousand reports wait at once; the oldest is given up on first.

Known gaps: the waiting reports are held in memory, so a restart loses them (the
address is then not suppressed, as before this route was used); a spool that has not
opted in never learns of the drop.

### health HealthState

Whether the estate's dead-man's switch should keep hearing from this
process. Deliberately minimal — a single consecutive-submission-failure
counter, not a per-class oldest-undrained-age metric, which needs a
design decision on what a "class" is here that this story does not make;
filed separately rather than built speculatively.

What this does cover: a collector that cannot submit anything to mx1 —
wrong credential, mx1 down, every connection refused — must not keep
paging "healthy" forever just because its own liveness loop is still
running. `recordFailure` is called only on a delivery (SMTP submission)
failure, never on a drain fetch failure against one host among several —
one unreachable spool among many healthy ones is not "the collector is
stuck", and conflating the two would suppress the heartbeat over a single
host's routine outage.

### heartbeat onCycleComplete

Call once per target, once per completed poll cycle for that target —
drained-and-delivered or drained-nothing, it does not matter which, an
empty poll is a success. Never call it for a cycle that errored (a drain
failure against that host) or that never finished (a wedged loop):
omitting the call is exactly what silences the switch for that target.
Never called on this module's own timer, deliberately: a timer
independent of the callers' loops keeps firing exactly while one of them
is wedged (blocked on an unresolved fetch, a held socket, anything that
never returns), and a ping driven by anything other than every loop's own
forward progress would report that a stuck worker is alive. This is the
mechanism behind LLD-8 §03b's dead-man's-switch requirement and its
load-bearing mark: silence and failure must look identical, never
silence looking like health.

### heartbeat createDeadMansSwitch

The estate's shared dead-man's-switch client — pings Healthchecks.io (or
the local instance standing in for it in proof) once per period in which
every currently-expected target has reported a completed poll cycle,
never on an interval of its own. An idle worker that keeps completing
empty cycles keeps pinging, so the switch stays up (LLD-8 §10b's control
case, load-bearing: an idle worker with nothing to drain must not page);
any one target whose loop stops progressing — crashed, wedged, or
permanently failing its drain — simply never reports again, which is
enough on its own to withhold every subsequent ping: many sites having
zero mail in a cycle is not a failure, but one site never completing a
cycle is, and it must silence the switch exactly as a fully wedged worker
would. The switch itself (via the Healthchecks period/grace configured
against it, which this module treats as an external, incidental tuning
knob) turns Late then Down on its own schedule once pings stop, no timer
or watchdog needed here.

Bookkeeping: a target id reported via `onCycleComplete()` is held in a
per-period set until every id `getExpectedTargetIds()` currently names is
present, at which point the switch pings (subject to `shouldPing()`) and
the set is cleared for the next period. A target that drops out of the
expected set (removed from the descriptor) is simply no longer required;
one that is added starts the next period absent, same as any other.
Pings are at least a minute apart: while mail flows a cycle takes well under a
second, and Healthchecks takes five pings a minute for one check. A period that
is complete too soon keeps its set, and the next cycle after the minute pings.

The ping itself is fire-and-forget: `onCycleComplete()` never returns a
promise the caller could accidentally await, because awaiting a slow or
hung ping request inside the collector's own poll loop would make the
switch's own liveness check the next thing that wedges the worker it is
meant to protect.

### bulk and login lanes (lanes.ts)

Two lanes share the drain loop. Login (transactional) mail is a wire
message with no `emailId`; bulk mail carries one. The loop delivers each
batch's login messages before its bulk ones, and each lane spends its own
bucket: login the `COLLECTOR_LOGIN_MESSAGES_PER_HOUR` bucket, bulk the
estate throttle below.

The bulk rate is the lowest of the configured ceiling, a ramp file
(`COLLECTOR_BULK_RAMP_PATH`) and, while the IP2 newsletter lane is on, an
hourly ceiling of `ceil(effectiveCap / 24)` (never below 1), where
`effectiveCap` is the daily cap the IP2 state file carries. The hourly term
spreads that day's cap across the day through this same throttle. A missing or
invalid state file gives the slow unreadable rate of 1 per hour, the same as an
unreadable ramp, and the IP2 lane itself holds. The ramp file is shaped as data:

```json
{
  "startedAt": "2026-11-11T00:00:00.000Z",
  "steps": [
    { "afterDays": 0, "messagesPerHour": 20 },
    { "afterDays": 7, "messagesPerHour": 100 }
  ]
}
```

The rate is the last step whose `afterDays` has passed. Before `startedAt`,
the first step applies. A configured ramp that is missing or invalid runs
bulk at 1 per hour: late, not lost. The file is re-read when its mtime
changes; a rewrite that does not parse keeps the last good schedule.

A bulk submission that mx1 answers with `421 4.7.28` or `451 4.7.650`
halves the bulk rate for at least 10 minutes. A second such reply inside
that hold halves it again. The reduction clears once the hold passes. The
enhanced code counts only at the status code position of a reply line, so
the same digits in an address or a URL do not match. The deferral also
empties the bulk bucket, so the lower rate starts from nothing and a full
bucket is never released at once. The hold is written to
`COLLECTOR_BULK_DEFERRAL_STATE_PATH` (temp file, fsync, rename) and read back
at start-up, so a restart inside the hold keeps the halved rate. A hold end
later than one hold period from now is clamped to one period.

`startedAt` must be a complete ISO-8601 instant with a date, a time and a
zone, no later than five minutes ahead of the clock and no older than 366
days. Anything else makes the whole file invalid, so a typo such as `11` or
`2020` can never jump the ramp to its last step: the last good schedule is
kept, or with none loaded bulk runs at 1 per hour, which is never above the
first step.

Limits, stated so they are not mistaken for guarantees:

- A login message that arrives while a bulk batch is being worked waits for
  that batch to finish: the shim's drain has no class filter, so the
  collector cannot claim login rows past the bulk ones already leased to it.
  Lowering the wait needs a class-aware claim on the shim, a change outside
  this service.
- The collector sees only mx1's own replies. Receiver-side deferrals sit in
  mx1's queue and never reach this process. Per-destination caps belong in
  mx1's settings, not here.
- The ramp's evidence gate (rising only on clean bounce and complaint
  numbers) is not enforced by code: whoever edits the file applies it.

### IP2 newsletter lane (ip2Lane.ts)

The newsletter lane (`mx1Lane` = `nl`: every newsletter on mx1, and no other mail) leaves mx1 from the second sending IP, and nothing on mx1 caps it. This
file is the warm-up's only enforcement point, so the lane must not send before
it is on. Off while `COLLECTOR_IP2_STATE_PATH` is unset: every existing
behaviour is untouched.

A newsletter-lane message takes a place before it is submitted, under three
checks in this order: the operator's holds, the day's cap, then the destination
group's cap. Without a place the message is left unacked, so the shim offers it
again, and it goes on a later pass or the next UTC day. It is never sent on the
sign-in address, to Sweego, or any other way. Sweego mail never reaches this
file and is never counted.

The stage table, per UTC day (total; Gmail / Microsoft / Yahoo), pinned by a
test to the accepted design:

| Stage | Total | Gmail | Microsoft | Yahoo |
| ----- | ----- | ----- | --------- | ----- |
| 1     | 50    | 25    | 15        | 15    |
| 2     | 100   | 50    | 30        | 30    |
| 3     | 200   | 100   | 60        | 60    |
| 4     | 400   | 200   | 120       | 120   |
| 5     | 800   | 400   | 240       | 240   |
| 6     | 1,600 | 800   | 480       | 480   |
| 7     | 3,200 | 1,600 | 960       | 960   |

A recipient domain outside the three groups counts against the total only.
The domains of each group are the `DESTINATION_DOMAINS` constant (Gmail:
gmail.com, googlemail.com; Microsoft: outlook.com, hotmail.com, live.com,
msn.com and their .co.uk forms; Yahoo: yahoo.com, yahoo.co.uk, ymail.com,
rocketmail.com), matched exactly. No destination cap applies to the
transactional lane.

The state file is written by the operator and re-read on every message:
`stage` (1 to 7; the clean-evidence gate that moves it is the operator's, not
code), `held` (stops the whole newsletter lane) and `destinationHolds` (a list
of `gmail`, `microsoft` or `yahoo`, each stopping that group). A missing or
invalid file while the path is set holds the newsletter lane and logs
`ip2_lane_held`; the sign-in lane is unaffected. It recovers on the next read
of a valid file.

The day's count is reserved before the submission and written down (temp file,
fsync, rename) in `COLLECTOR_IP2_COUNTER_PATH`, so a restart never resets the
day. The day is the UTC day of the collector's clock; a day that has passed
starts a fresh count, and a clock set back does not. A counter file that is
there and cannot be read holds the lane until it is repaired, never a reset on
a guess; a missing file is a first run. A message already holding a place (a
retry) takes no second one. A place is given back only when the submission
definitely took nothing (the connection, login, sender or a recipient was
refused before any data, or a stop came before the send), and only by the offer
that took it; anything that may have been taken stays counted.
`ip2State(lane)` answers stage, sent today, cap and held for the later alert
signals.

Demo mail rides the newsletter lane, so its sign-in links could eat the blog's
first sends: in stages 1 and 2 demo mail may use at most 20 percent of the
day's total (`DEMO_SHARE_PERCENT`), and all of it from stage 3. It also counts
against its destination group. One constant, reversible.

Limits, stated so they are not mistaken for guarantees:

- The shim's drain claims with a batch limit and no class filter, and offers an
  unacked row again every lease, oldest batch first. A held newsletter backlog
  of one batch limit (25) therefore fills every claim for that host's spool and
  a later newsletter behind it is not offered until the backlog is acked
  (recorded against the real store in
  `services/mailgun-shim/test/unit/store.heldRowsCrowdOutLaterBulk.test.ts`).
  Sign-in mail is claimed first and is not crowded out. The switch-on waits for
  a class- or hold-aware claim on the shim.
- The collector sees only mx1's acceptance. Gmail 421, SNDS and blocklist stop
  conditions arise in mx1's queue, so nothing here writes the state file: the
  operator sets `held` or a destination hold.
- The hourly ramp and the deferral halving are unchanged and apply as well.

### throttle token bucket

The estate-wide token bucket, in messages/hour. This is the shim's own
per-spool bucket (`services/mailgun-shim/src/throttle.ts`), relocated
rather than copied by import: that module's own comment documents why it
has to move once every host gets its own spool (LLD-6's end state) — N
spools each independently allowed up to `messagesPerHour` is N times the
intended rate against the one address that carries mx1's sending
reputation. This collector is the single egress point every spool's mail
converges on, so it is the one place left that can still bound the real
rate; the shim's bucket stays where it is, gating how much any one spool
can hand over in a single drain, never the estate total.

`messagesPerHour` from the constructor or the override file must be finite and
positive. An Infinity or NaN is not adopted: the previous rate stays, or the
default of 50 where there is none.

Starts with exactly one grace token, not a full bucket and not zero, for
the same reason the shim's own bucket does: zero would make the very
first message this process ever forwards wait out a full
1/messagesPerHour hour before anything has actually burst, breaking this
story's own "within a second of enqueue" cold-start criterion for no
protective reason; a full bucket would let a freshly restarted collector
burst up to the hourly cap immediately, defeating the point of a ceiling
that exists to protect mx1's IP reputation across restarts, not just
within one process lifetime.

### fakeShimServer FakeShimServer

A real local HTTP server implementing the same wire contract as
`services/mailgun-shim/src/routes/drain.ts` (`GET /drain`,
`POST /drain/ack`, the `WireMessage` shape, drainCount-gated acks) —
exercised over a real socket by the tests in this directory, never
imported from the shim itself (each service here is an independent
package; see `drainClient.ts`'s own comment on why this collector is
proven against the contract by running something real, not by sharing
code with the shim).

`enqueue()` and `simulateLostAck()` give tests direct control over the
two cases this story's Done criteria name explicitly: a message that
should never be offered at all (never enqueued here), and a message whose
ack the collector never gets a chance to send (lease lapses via
`simulateLostAck()`, which re-offers it under a new drainCount exactly as
the real shim's `claimForDrain`/lease-lapse path does).

`leaseMs` gives the double the real spool's timed lease: a claimed row is
offered again once it lapses. A stop aborts the collector's poll, and the spool
can read that poll's request after the abort. It then claims a row for a
connection nobody reads, as the real spool can too
(`services/mailgun-shim/src/routes/drain.md`, "A held request whose client has
gone"). Without a lease the row stays held for ever and the next runtime never
sees it. A test that queues mail around a stop sets `leaseMs`.

### collectorLoop test proactive throttle reload

`throttle.ts`'s own `waitForToken()` already calls `reload()` on every
attempt while a message is actively waiting for a token — that path was
never the gap. The gap is a collector with no message in flight at all:
nothing calls `waitForToken()`, so nothing reloads, unless the main loop
itself reloads on every iteration regardless of drain content
(`collectorLoop.ts`'s own call, right after re-reading the live target).
This test isolates exactly that: the collector sits idle on empty drains
for a while, the file is edited, and only then does a message get
enqueued — proving the new rate was already loaded before there was
anything to throttle, not fetched reactively once needed.

### wiring test end-to-end wiring

Everything else in this directory either proves the real
`DescriptorTargetStore` reads only the descriptor
(`descriptorTargets.test.ts`) or proves the loop only ever drains what a
`TargetStore` names (`collectorLoop.test.ts`, against a plain test
double). This file is the one place both halves run together through the
real construction path `server.ts` uses — a real `DescriptorTargetStore`
reading real descriptor files on disk, feeding the real collector loop —
so a break in the wiring between them (not just in either module's own
logic) has somewhere to show up.
