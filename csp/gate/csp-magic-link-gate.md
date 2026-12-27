# csp/gate: the magic-link gate

The third gate beside the content-policy regression gate (hostile content is
blocked) and the checkout gate (legitimate payment traffic is not). This one
proves a reader can sign up, follow the link in the mail they are sent, and be
signed in, all under the strict policy, with the browser reporting **zero**
content-policy violations. It needs no real mail: the tenant's mail goes to a
spool on the gate's own Docker network and stays there.

## What it runs

`magic_link_gate.py` (Docker, Node 22.18 or later, Chromium via `csp/proof`,
render-core built):

1. Starts a mail spool (`scripts/mail-gate/spool-standin`, built locally; set
   `CSP_MAGIC_LINK_SPOOL_IMAGE` to run the pinned mailgun-shim instead) on a
   private network with a fixed subnet, and registers a sender domain with it.
2. Starts the pinned Ghost image as a disposable tenant: sqlite, local scanning
   storage, its mail transport pointed at the spool by name (the spool key reaches
   it through the environment only), and its widget addresses taken from
   render-core's own table (`csp/proof/render-widgets.ts` prints
   `OWN_ORIGIN_WIDGETS`), the addresses a tenant on `widgets: 'own-origin'`
   gets, so Portal loads from the tenant's own origin.
3. `csp/proof/setup-content.mjs` takes Ghost through setup and publishes a post;
   `csp/derive/derive-script-hashes.mjs` derives the theme's script hashes from
   the clean pages; `csp/proof/render-header.mjs` renders the enforcing policy
   through render-core's built output. A Caddy origin then serves that policy.
4. `csp/proof/capture-magic-link.ts` drives a real Chromium: Portal's sign-up
   form is filled and sent, the magic link is read out of the spool
   (`csp/proof/mail-link.ts` decodes the MIME), followed, and Ghost must serve
   a member session; Portal's account page must then show the member. Violations
   are collected from every frame (Portal is an iframe), and every request off the
   tenant's origin is recorded.
5. `magic_link_verdict.py` judges the capture. Green only when every step ran in
   order, the mailed link points at the tenant's own origin, Ghost sent the
   browser back with `action=signup&success=true`, Portal's script was served
   from `/bl-assets/portal.min.js` on the tenant's origin (so a clean report is
   not a page that never ran Portal), nothing but an image left the origin, and
   no frame reported a violation.

Run it:

```sh
PATH=<node 22.18 or later>:$PATH csp/gate/magic_link_gate.py [--sabotage=MODE] [--policy=customer] [IMAGE]
```

## Customer mode (`--policy=customer`)

The same run, with the policy the customer site is served instead of one derived
from the tenant. The policy is the `policy` value of
`csp/customer-policy/customer-policy.json`, read and never derived; the derive and
render steps are skipped. A missing, malformed or empty file refuses (exit 2).

The sign-up round trip runs first, unchanged, under that policy. Then
`csp/proof/capture-customer-site.ts` checks the site as a customer would use it,
and `csp/gate/customer_site_verdict.py` judges what it printed:

- **Every theme** in `themes/manifest.json`: activated through the Admin API, its
  home and post pages loaded, zero `script-src` violations (check `theme:<name>`).
  The verdict reads the theme names from the manifest itself, so a theme the
  capture skipped is red.
- **Comments** on the `source` theme, with `comments_enabled` set to `all`: the
  signed-in member posts a comment and sees it rendered in the comments frame.
- **Ghost Admin**: the owner's session opens the post editor at
  `/ghost/#/editor/post` (check `admin-editor`).
- **The private site**: `is_private` and a password set through the Admin API, the
  front page loaded with no cookies and the access form seen, then `is_private`
  turned off again (check `private-site`).

Green only when every check ran and held, no check recorded a violation, and the
site's pages made no request off the tenant's origin other than an image. A check
that cannot run is red, never skipped. The member's signed-in state is written to a
temporary directory and removed on every ending; the owner's session reaches the
capture by environment only.

Sabotage in this mode:

Here the site checks alone decide the exit code, so a red sign-up cannot stand in
for a site check that is unable to fail.

- `--policy=customer --sabotage=no-self-script` (as above) must exit 1.
- `--policy=customer --sabotage=no-theme-hash`: Edition's hash, the entry for
  `edition/default.hbs`, is removed from the policy. The sign-up runs on Source and
  is untouched, so only the `theme:edition` check can go red, and it must.
- `--sabotage=no-inline-style` refuses (exit 2): the customer policy has no
  `'unsafe-inline'` in `style-src` to remove. `--sabotage=portal-on-cdn` runs and
  is expected to go red, but it is not in CI.
- `--sabotage=no-theme-hash` without `--policy=customer` refuses (exit 2).

The exit code is the verdict: 0 green, 1 red, 2 a refusal or a setup failure.
`CSP_MAGIC_LINK_PORT` (4331) and `CSP_MAGIC_LINK_DRAIN_PORT` (4332) move its two
host ports. It never runs against a host: every address is on the machine.

## Sabotage modes

Each breaks one thing the page needs, and must exit 1. A mode that finds nothing
to break in the rendered policy refuses (exit 2) rather than passing.

- `--sabotage=no-inline-style`: `'unsafe-inline'` removed from `style-src`.
  Portal writes its styles into its iframes, so every frame reports a
  `style-src-elem` violation.
- `--sabotage=no-self-script`: `'self'` removed from `script-src`. The theme's
  and Portal's own scripts are blocked and Portal never opens.
- `--sabotage=portal-on-cdn`: Ghost is given no widget addresses, so it keeps its
  compiled-in jsDelivr ones, which is what a tenant on render-core's default
  `widgets: 'cdn'` has. The policy blocks Portal's script and the sign-up form
  never renders. This is the one a tenant stack meets when the enforcing policy is
  switched on without `widgets: 'own-origin'`.

## Notes the run prints

Customer mode prints the same notes for images, and the customer verdict prints
the third-party images its capture saw.

The policy allows an image from any https origin, so a third-party image is not a
violation and the verdict does not fail on it, but the run prints it. A run today
shows Ghost's stock cover images from `static.ghost.org` (the default theme) and
the member's Gravatar (Portal's account page), the second of which sends a hash of
the reader's address to Gravatar.

## What it does not prove

- **Real mail.** The mail goes to a spool. Whether a message leaves the platform
  (the sending identity, the demo host's spool) is the mail programme's, not this
  gate's.
- **A deployed tenant.** The edge is a Caddy origin carrying the rendered header,
  not the production edge, and the Ghost is the pinned image with sqlite. Nothing
  here passes `widgets: 'own-origin'` or an enforcing policy to a deployed stack.
- **Sign-in and the paid path.** Sign-up is the flow; the sign-in link uses the same
  page. Paid checkout is the checkout gate's.
- **Any browser but Chromium.** WebKit crashes on the owner's Mac.
- **A deployed site.** Customer mode checks a local Ghost behind a Caddy origin
  carrying the customer policy. No deployed customer site is reached, and the edge
  that serves real customers is not this origin.
- **The paid path.** Customer mode checks sign-up, comments, the editor and the
  private site. Payments are the checkout gate's, and no paid flow runs here.
- **Third-party requests of the theme pages beyond images.** Any such request off
  the origin is red by design; nothing here admits one.

## Tests

`python3 -m unittest discover -s csp/gate -p 'test_magic_link_*.py' -v` (the runner
against recording fakes and the verdict against captures; each file also mutates
the real source one rule at a time and requires red), `python3 -m unittest discover
-s csp/gate -p 'test_customer_site_verdict.py' -v` (the customer verdict against
captures and a manifest), and from `csp/proof`:
`pnpm run typecheck`, then `node --test mail-link.test.ts` (the MIME decoding).
