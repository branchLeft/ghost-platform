# probe_private_packages.py

Fails if a mirror package that must be private can be read without a credential.
Reports the derived images as an inventory and never fails on them.

Usage:

    probe_private_packages.py [--images PATH] [--list PATH]

The registry prefix comes from the mirror list (images.json "registry"). The
packages that must stay private ("mirror"), the private packages that sit
directly under the owner and not in the mirror namespace ("owner_private", for
example priv/example), the derived images that are inventoried
("derived"), and the control package that must be served ("control") come from
.github/image-mirror/private-packages.json.

For each package the probe asks the registry for an anonymous pull token (the
token request carries no credential and no Authorization header), then lists
the package's tags with that token. GHCR answers the token request by the
package's state, and the probe reads exactly that:

    200  a public package: the token is issued, the tags are then listed
    401  a package that exists and is not public: the only refusal that passes
    403  a package that does not exist: a wrong or empty namespace looks like this

A 403 or 404 is never a pass. A refusal from a namespace that holds nothing
proves nothing, so a missing package is a failure, the same as a package served.

A "mirror" name is probed at <registry prefix>/<name>; an "owner_private" entry is
a path probed at <owner>/<path>. Both get the verdicts below. The "owner_private"
key may be absent, and is absent today: no private package sits directly under the
owner's priv/ namespace. When present it must be a non-empty list of package paths
(lower-case segments joined by single slashes) with no repeats, none of which is
a derived or control name. Every private package on registers/packages.json
under priv/ must be listed there (checked by the tests).

Verdicts for the mirror and owner_private packages, fail-closed:

    mirror package served           -> FAIL
    mirror package refused (401)    -> pass
    mirror package missing          -> FAIL (403/404: wrong namespace, or never published)
    mirror package unknown answer   -> FAIL (a 5xx, a timeout, a bad token reply)
    control not served              -> FAIL, the probe itself is broken

The derived images (<owner>/<name>: db-recovery, drain-sidecar, mail-collector,
mailgun-shim, demo-edge, portal-apps) are public today and most of their
consumers pull them anonymously. Making them private is a separate story. Each
is probed and printed as `DERIVED-INVENTORY <served|private|gone|unknown>`, with
a summary line, and none fails the run. An unknown answer is printed, never
dropped.

The retired public namespaces are probed and reported as an inventory, each row
printed `LEGACY-PUBLIC <served|refused|missing|unknown> <repo>`:

- `<owner>/mirror/<name>`, for every name in the mirror list;
- `<owner>/mirror-private/<name>`, for every name in the frozen "retired_private"
  list in private-packages.json. The mirror first wrote there and the packages
  were created public, not private as intended; the namespace was abandoned for
  `mirror-private2` rather than reused.

See scripts/mirror-images.md. GitHub cannot make a public package private again,
so those stay public until the owner deletes them; served, now private, gone or
unknown is each reported and none fails the run. The "retired_private" list may
be absent; when present it must be a non-empty list of package names with no
repeats. Its names may repeat the current mirror names, since the same images
were published under both namespaces.

Exit 0: every mirror and owner_private package refused (401) and the control served, whatever the
derived inventory and the retired namespaces say.
Exit 1: a mirror or owner_private package served, missing or unknown, or the control not served.
Exit 2: a list is unreadable or inconsistent with the mirror list, including an
unreadable or repeated derived or retired_private name.
