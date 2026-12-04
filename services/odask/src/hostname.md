# hostname.ts

## Syntactic validity

`isSyntacticallyValidHostname` asks whether a value could be a DNS hostname at
all, not whether it is one this service serves. It runs before any lookup, so a
malformed `domain` value is refused on its shape, never on what it happens to
collide with in the served set. Caddy's own SNI value is untrusted input that
arrives as a query parameter (LLD-5 risk tier: "admission control and input
parsing").

A label is an RFC 1123 label: 1 to 63 characters, letters, digits and hyphens,
never starting or ending on a hyphen. The pattern is applied per label rather
than as one pattern over the whole string, so a length violation on one label
fails clearly instead of as a generic "no match". A single trailing dot is a
valid FQDN spelling; more than one is not.

## Normalisation

Hostnames are compared case-insensitively and without a trailing dot, so two
spellings of the same SNI value cannot disagree about membership in the served
set.

## Every interface address

`isEveryInterfaceAddress` asks whether an address is what Node's `net` module
binds an "every interface" request to once `listen()` has succeeded, not what
an operator typed. Three literals cover every platform-normalised form measured
on macOS and Linux. The operator-typed spelling space is unbounded, which is
why the string check in `config.ts` is only a friendly early error, never the
real guard. The README has the longer account:
../README.md#hostname-iseveryinterfaceaddress.

## Served hostnames

Which hostname a descriptor is served on, and which descriptors must never reach
a per-hostname certificate decision at all (a demo's `ours` hostname, a `theirs`
fqdn that is itself one of the platform's own owned domains, a multi-label
`ours` sub), is render-core's `servedHostnameOf`. `descriptorStore.ts` imports
it rather than re-deriving it here. A second copy of that logic is how it
diverged the first time: this file carried its own version that ignored
`descriptor.kind` and never checked `sub`'s shape, which admitted a demo slot's
own hostname into the served set.
