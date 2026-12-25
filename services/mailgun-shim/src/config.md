# config.ts

## Unauthenticated connections per source

Bounds one source address's own share of the unauthenticated pool that is
admitted WITHOUT waiting, checked before the global backstop above. A
credential-less peer holding (or churning — replacing each connection the
instant it's refused or evicted) idle connections can never occupy more
than this many instantly, however many it opens: churn defeats a purely
time-based deadline (reconnect faster than it expires) and a purely
global count-based cap doesn't need many addresses to exhaust. A single
legitimate Ghost source is not always at 0 or 1 concurrent connections —
several members signing in at once each open their own connection, and
scrypt's own per-AUTH cost means more than a few can be simultaneously
unauthenticated for real — so a burst past this cap waits rather than
being refused; see the two settings below.

## Recipients per message

Ghost's SMTP transactional sender always addresses exactly one recipient
per message (LLD-6 §03) — 50 is generous headroom above that, not a fit
to any real send this listener should ever see, and bounds one
credential's envelope fan-out per message. smtp-server rescans its whole
rcptTo array on every RCPT, so an unbounded envelope costs quadratic CPU
on this connection and starves every other submitter sharing the process
while it runs. A message over the cap is refused mid-envelope with a
temporary failure (RFC 5321), never trimmed and accepted: trimming would
return a false success for the recipients silently dropped. This is the
SMTP front door's own cap — the HTTP Mailgun-shaped route carries
Ghost's bulk newsletter sends and has its own cap of 1,000, set in
mailgunFields.ts (see mailgunFields.md#multipart-limits).

## The drain port

`SHIM_DRAIN_PORT` moves the drain handover onto a listener of its own and
leaves the mail API port with no `/drain` route. It is read as set whenever it
is defined: an empty or non-numeric value, or one equal to `PORT`, stops
startup instead of falling back to the combined listener, because the
combined listener is the one that serves `/drain` to every tenant network. Left
undefined, the shim serves both on `PORT`.

`SHIM_DRAIN_HOST` is the one address the drain listener binds. It is required
whenever `SHIM_DRAIN_PORT` is set and has no default, so leaving it out can
never reproduce a listener on every interface: an unset or empty value, a
hostname, or any wildcard spelling (`0.0.0.0`, `::`, `::0`, the all-zeros and
IPv4-mapped forms) stops startup. Loopback inside the container is not an
option, because the host's published port is forwarded to the container's
address on the one network that is not internal; the deployment gives the
spool a fixed address on that network and passes it here. With no
`SHIM_DRAIN_PORT` the variable is not read.

`SHIM_EVENT_RETENTION_DAYS` sets how long event rows are kept before the
cleanup pass deletes them. It defaults to 30 and must be a positive whole
number; anything else falls back to 30. See `store.md#pruning-events`.

## The drain token

Exactly one of `SHIM_DRAIN_TOKEN` (the raw token) and `SHIM_DRAIN_TOKEN_SHA256`
(its SHA-256, 64 lowercase hex characters) must be set. An empty value counts as
unset. Both set, neither set, or a malformed hash stops startup. The messages name
the variables and never a value. See drainAuth.md#the-token-as-a-hash.
