# provision-owner.mjs

## Overview

A freshly started Ghost has no owner, and its setup route creates one for
whoever calls first. This creates the real owner from the app host before the
tenant's hostname is served, so the setup page is never the way in. The edge
also refuses the route for every hostname (`hetzner/edge/render.md` in
`shared-infra`), but that is the second lock, not this one.

```sh
node provision-owner.mjs --container <name> --secrets-file /etc/branchleft/<slug>.env \
  --name <owner name> --site-url <https url> --site-title <title> [--tagline <text>]
```

`--tagline` is optional. It is the new site's tagline (Ghost's `description`
setting), copied exactly as given and sent on stdin like the other values. When
it is absent, or empty, the tagline is set to empty, so Ghost's default line
does not show. It is read on a fresh build only: a re-run never writes it. A
`--tagline` with no value after it is refused, never read as blank.

The owner's address is the `GHOST_OWNER_EMAIL` line in `--secrets-file`, the
tenant's root-only secrets file. It is never an argument: argv is visible in
the host's process list and in shell history, so `--email` is refused as an
unrecognised argument. The file's other lines are not read.

## Flow

1. Reads Ghost's setup status from inside the container. A Ghost that already
   has an owner is left untouched and reported as `alreadySetUp`, but only if
   that owner's email matches `GHOST_OWNER_EMAIL` (case aside). A different owner means
   someone else claimed it first, so the script refuses with
   `OwnerProvisionRefusedError` rather than reporting success. A second run
   never sends a second link or changes anything.
2. Creates the owner through Ghost's own setup route, with a password
   generated inside the container and dropped. It is never printed, logged,
   or placed in argv or env, so no one holds it. The owner's address, name and
   tagline reach the container on `docker exec` stdin, not in its argv. On this
   fresh build the tagline and the blank X and Facebook settings are written.
3. Asks Ghost to email the owner a password-reset link. That link is how the
   owner first signs in and chooses a password: the owner receives a link,
   never a password.

Ghost's own setup route is used rather than writing rows, so the owner is
exactly what Ghost makes: role, slug, settings and the first-run state.

Requests go to Ghost on its loopback listener inside the container, with the
site's `Host`, `Origin` and `X-Forwarded-Proto: https`, because Ghost
redirects or rejects a request that does not look like its configured URL.

## Result

One JSON line: `{created, alreadySetUp, linkRequested?}`. Ghost refusing a
step throws `OwnerProvisionRefusedError` with the status it answered.

Ghost reads its settings only when it starts, so the script restarts the
container after changing them. It does so even when a later step fails, such as
the sign-in link, and then reports that failure. If the restart fails as well,
the message says so: restart the container, because a second run does not.

## Order of use

Run it after the container is healthy and before the hostname is added to the
edge's registry, so the site is never reachable while it has no owner. If the
sign-in email cannot be delivered the owner exists and the link request can be
repeated by the owner on Ghost's own sign-in page.
