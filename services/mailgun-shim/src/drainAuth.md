# drainAuth.ts

## requireDrainToken

The drain endpoint's only credential (LLD-6: "the drain endpoint hands
out mail, so it needs authentication"). A single shared bearer token
rather than the per-tenant scheme auth.ts uses for Ghost's Mailgun-shaped
calls: the drainer is not a tenant, it is the one caller this host ever
expects to reach in (mx1, or a test collector standing in for it), so
one credential naming that one relationship is the whole of what needs
proving — see docker-compose.drain-proof.yml for the network-level half
of this (no route off the host at all, so a stolen token still has
nothing reachable to replay against except this one service).

## The token as a hash

`SHIM_DRAIN_TOKEN_SHA256` may stand in for `SHIM_DRAIN_TOKEN`: 64 lowercase hex
characters, the SHA-256 of the token. Exactly one of the two must be set
(config.md#the-drain-token). The host then holds only the digest, which is safe to
publish, and the caller holds the token.

The check digests the presented token and compares it with the configured digest,
both with `timingSafeEqual`. A hash is compared as a digest, never as text, so
presenting the hash itself as the bearer token is refused. Presenting the raw token
is what is accepted in both forms. With `SHIM_DRAIN_TOKEN` the accepted set is the
same as before.
