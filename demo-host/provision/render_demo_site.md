# render_demo_site.py

## What it renders

The whole demo Caddyfile (`render_caddyfile`), from render-core's
`EdgeSiteBlock` JSON, one file per occupied slot:

1. The global options and every slot's upstream snippet from
   `render_demo_edge.py`, printed once.
2. One site, `*.<base>`, holding the TLS source and then, for each occupied
   slot, a `host` matcher and a `handle` that carries that slot's gated
   directives (`render_slot_body`).
3. A final `handle { abort }`, so a name that is no slot's gets no site.

Each slot's body imports the slot's own snippet, so the two colours and their
per-colour health check (`X-Colour-Upstream`, answered by the slot's health
router) are the same ones `render_demo_edge.py` already pins.

```text
render_demo_site.py --base BASE --site 0=EDGE0.json --site 1=EDGE1.json --trial-form URL \
    --dns-directive 'dns PROVIDER {file./ABSOLUTE/PATH/TO/TOKEN}' [--out FILE] [--gate-env-out FILE]
```

## What the wildcard form guarantees

- **One certificate subject.** The only site address is `*.<base>`, so Caddy
  manages the single subject `*.<base>` and no slot hostname is ever a
  certificate subject. A per-host `https://<host>` site would make Caddy
  obtain one certificate per slot name; that form is removed, not kept behind
  a flag.
- **No slot name in the certificate log.** Certificates are logged by subject
  name. With only the wildcard certificate, a slot's name is never in one.
- **A name under the wildcard that is no slot's gets no site.** The final
  `handle { abort }` closes the connection with no status line and no body.
  Without it Caddy answers an empty 200 for any such name.
- **Slots are one label below the base.** A wildcard certificate covers one
  label, so a slot host with more labels is refused when rendering. A name
  with two labels below the base is not covered by the certificate, and the
  TLS handshake fails (observed on a real Caddy, not asserted by the proof
  script).
- **No fallback certificate source.** Exactly one TLS source is required and
  there is no default. Without one the renderer refuses; it never falls back
  to a per-name certificate, HTTP-01 or `tls internal`.

## The front door (`--front-door`)

The per-slot form above needs one `--site` per trial, so a trial's name would
have to reach the edge's config. `--front-door` renders one static site for the
whole demo from a slot list and a policy, and nothing else:

```text
render_demo_site.py --front-door --base BASE --slots 0,3 --policy EDGE_JSON --trial-form URL \
    (--dns-directive 'dns PROVIDER {file./ABSOLUTE/PATH}' | --tls 'tls internal') [--out FILE]
```

- **No name in the output.** There is no host matcher and no trial's name, so
  the text is the same whatever the trial. `--policy` is any edge JSON of the
  release; only its policy fields are read (gate kind, `requestBodyMaxSize`,
  the content policy and its mode), and the output does not change with its
  `displayHostname`.
- **Slots.** `--slots` is comma-separated. Refused: a missing `--slots`, a slot
  given twice, and any number outside the slot table, `render_slot_sudoers.SLOT_NAMES`
  (`0` to `6`, the broker's seven). Only the listed slots' upstream snippets are
  rendered.
- **An empty list** (`--slots ""`) is allowed: the front door is then only the
  refusal. Every trial request gets a 403 from the route itself and the gate is
  not asked about it; the gate's own paths and the start page still answer. It
  is the first front door to run, to prove the certificate with nothing behind
  it. Its sabotage (an empty list falling back to every slot) is in
  `sabotage_render_demo_site.py`, and `FrontDoorEmptyCaddyTests` runs it on real
  Caddy.
- **The routing.** Caddy removes the visitor's slot header (the hyphen and the
  underscore spelling, so every case and repeat goes) before the gate is asked.
  `forward_auth` copies the slot header from the gate's 200 only. Each listed slot
  is one header match. Anything else (no header, a header the gate did not send,
  a slot not in the list) reaches a final `respond 403`.
- **The gate down.** `forward_auth` returns the gate's own status (a 401 or a
  503), or 502 when the gate drops the connection. No slot is proxied.
- **The gate's own paths and the start page** are answered before the gate, as
  in the per-slot form. The site has no `abort`: a name the gate does not know is
  the gate's to answer.
- **The refusals** after the gate (members import, theme install and upload,
  Admin API addresses, uploaded active content), the federation refusal, nosniff,
  noindex, the upload limit and the policy header are the same text as the
  per-slot form. Both forms render them through `render_policy`,
  `render_refusals`, `render_gate_own`, `render_federation_refusal` and
  `render_error_headers`, so they cannot drift apart.

No caller on main uses `--front-door`. `demo1_build` still calls the per-slot
form (`ansible/roles/demo1_build/tasks/_site_candidates.yml` in shared-infra), so the per-slot form stays until the carry
moves to `--front-door`.

Proof: `test_render_demo_site.py` holds `FrontDoorTests` (the text and its order),
`FrontDoorSlotListTests` and `FrontDoorCommandLineTests`, and `FrontDoorCaddyTests`,
which runs a real Caddy on the host network against a stub gate and stub colours
in the test process. The Docker classes run in the `repo-tooling-ci` step on the
Ubuntu runner, as `FederationCaddyTests` does. The sabotages `front door: the
visitor's own slot header is not removed` (both spellings) are in
`sabotage_render_demo_site.py`.

## The TLS source

- **`--dns-directive`, the production source.** One DNS-challenge directive,
  `dns <provider> {file.<absolute path>}` or `dns <provider> {env.NAME}`,
  placed inside the site's `tls { ... }` block. The wildcard certificate is
  obtained by DNS-01. The directive carries one placeholder, so Caddy reads
  the DNS token at run time from a root-only file (or the environment) and the
  token is never in the Caddyfile. A literal token, the block form, a relative
  path, a `.` or `..` path segment, a newline or a second directive is
  refused, and the refusal message never echoes the directive because a
  refused one may be a literal token. The renderer cannot see the file: Caddy's
  `validate` passes with a missing or empty token file, so provisioning the
  file is the host's step. The block also sets `propagation_delay 2m`: Caddy takes the
  challenge record as published once the first of the zone's name servers has it, and
  the certificate authority may ask another that does not have it yet.
- **`--tls`, proof-only.** One `tls ...` line, for `scripts/test-demo-edge.sh`
  to pass `tls internal`. That is Caddy's local CA, whose root is trusted by
  the proof's client alone; no visitor's browser would trust it, and it
  issues no certificate a public log would hold. It is accepted so the
  edge can be proven live without DNS credentials or the public domain; it is
  not a production source and is never the default.

## The gates

- **Every path is gated.** There are exactly two handlers: the gate's own
  paths, `/__gate/login`, the portal sign-in's `/__gate/start` and
  `/__gate/enter` (none can hold a session yet) and the public font `/__gate/jost.woff2` (a visitor with no passphrase
  needs it to draw the page), and a catch-all that opens with `forward_auth`. No path matcher can stand in front
  of the catch-all, so `/ghost/` and `/ghost/api/admin/` cannot be exempted
  without adding a handler, which the unit test counts.
- **Members import refused, export left alone.** A `POST` to the import
  answers 403, after the gate, so a visitor with no cookie still gets 401.
  `GET` is not matched. The refusal follows what Ghost resolves, read from
  the tenant image (Ghost 6.55.0, `api-version-compatibility`): the legacy
  prefix `v2|v3|v4|canary` is stripped before routing, and express ignores a
  trailing slash, so `/ghost/api/v4/admin/members/upload`,
  `/ghost/api/canary/admin/members/upload/` and `/ghost/api/admin/members/upload`
  all reach the import. Two overlapping matchers refuse them: Caddy's
  normalising, case-insensitive `path` with `*` for the version (a new version
  is caught without an edit), and a `path_regexp` for
  `^/ghost/api/(v<digits>|canary)?/admin/members/upload/?$`. Both over-refuse
  rather than under-refuse. An earlier narrow single-path matcher was bypassed
  by four spellings; the live proof now sends each.
- **Theme upload and install refused, as on the tenant edge.** A `POST` to
  `/ghost/api/admin/themes/upload` or `/ghost/api/admin/themes/install`, with
  or without a trailing slash, and under any `/ghost/api/*/` version prefix,
  answers 403 after the gate, in the same eight-glob shape shared-infra PR 1717
  uses on the tenant edge. Ghost's own routes at v6.85.0 are the source; a theme
  reaches Ghost only through a route we run. The unit test pins the list to the
  tenant copy in order, so drift turns it red.
- **Federation is refused for every slot.** `/.ghost/activitypub*`,
  `/.well-known/webfinger*` and `/.well-known/nodeinfo*` answer 404 before the
  gate. A demo never has federation (render-core refuses an `on` demo), so no
  slot routes to a federation service. The refusal and the gate's routes sit in
  one `route` block in written order: Caddy runs a bare `respond` after a
  `handle`, so a refusal written after the catch-all never answers (502). The
  refusal is proven on real Caddy: `FederationCaddyTests` adapts the Caddyfile,
  checks the adapted route order, and asks a running Caddy for each path. The
  sabotages `demo host: no federation refusal` and `... matches no federation
  path` turn it red.
- **An uploaded file a browser would run is refused.** A request (any method)
  for a path under `/content/files/`, `/content/images/` or `/content/media/` whose name
  ends `.js .mjs .cjs .html .htm .shtml .xhtml .xht .xml .xsl .xslt .css .svg
  .svgz .kml .gpx` answers 403, after the gate (a visitor with no cookie still gets
  401). Ghost serves what a tenant uploads from the tenant's own origin, so the
  strict policy's `script-src 'self'` lets an uploaded `.js` run from a post's
  HTML card. See "Why uploaded active content is refused" below. It does not
  depend on the policy mode: it holds while the policy is report-only.
- **An upload is capped at 10 MiB, on every slot.** Each slot's `request_body`
  takes the smaller of its descriptor's `requestBodyMaxSize` and `DEMO_BODY_LIMIT`
  (`10MiB`, the owner's "10 MB" in binary units). A descriptor's smaller limit is
  kept as written (`5MiB` stays `5MiB`); a larger one, such as the tenant's `64MiB`,
  is rendered as `10MiB`. Either unit family is compared in bytes, so `10MB` is kept
  as `10MB`. A value that is not a Caddy size is refused, and so is zero,
  which Caddy reads as no limit. `AdminRefusalCaddyTests` checks the byte count
  Caddy itself makes of the unit.
- **`nosniff` on every response** (`X-Content-Type-Options`, deferred `>`
  form), so an extension the refusal does not list, served as `text/plain`,
  is not sniffed into script. The slot's `header` block does not reach an
  error response (a colour's 503 with no healthy upstream), so the site has
  its own `handle_errors` block with the same header. It sits at the site
  level: Caddy refuses it inside the imported colour snippet.
- **`noindex` on every response**, set with the deferred `>` form so the
  gate's own copy of the header is replaced rather than doubled (the live
  proof caught the doubled value).
- **The content policy** the descriptor was rendered with: `Content-Security-Policy`
  when the hash set was derived, `...-Report-Only` when it was not. Never
  guessed here.
- **No `data:` picture gets in or is drawn.** A write that carries one answers
  422, and every page but the admin's has a second, always enforced policy,
  `img-src 'self' https:`. See "Why a `data:` picture is refused twice".
- **Written text is capped at 2 MiB** (`WRITTEN_BODY_LIMIT`), an upload form at
  the 10 MiB above.
- **Refusals.** A gate kind other than `passphrase`, an admitted hostname, a
  hostname, size or policy that could escape the quoted Caddyfile text, a
  base that is not a plain lower-case domain, a slot host that is not exactly
  one label below the base, no TLS source or two, a `tls` argument that is not
  one directive, a DNS directive that is not one provider with one
  placeholder argument, a duplicate host or slot.

## The gate's environment

`--gate-env-out FILE` also writes the gate's environment file
(`render_gate_environment`): `LISTEN_HOST` and `PORT` where the Caddyfile
dials the gate, and `GATE_TRUSTED_PROXIES` set to the edge's own address,
all from `render_demo_edge.DEMO_EDGE_ADDR` so none is a second literal.

- **Why it must be set.** The edge shares the host network namespace, so
  for every visitor request the gate's socket peer is the edge. Unset,
  every visitor shares one attempt-ceiling bucket.
- **A host-local process can set its own source.** Trust is by address, so
  any process on the host that can open the gate's port is a trusted peer
  and may choose its source with `X-Forwarded-For`. A visitor cannot.
- **Exactly one address.** Never the 127/8 range, never a wildcard: the
  gate honours `X-Forwarded-For` only from a listed peer, so a wider list
  lets a visitor choose their own source. The default stays empty.
- **Not placed by `demo_go_live.py`.** Whatever starts the gate must load
  this file (`docker run --env-file`, or systemd `EnvironmentFile=`);
  `scripts/test-demo-edge.sh` runs the gate from exactly this file.

## What it does not do

It does not issue or check the certificate: whether the DNS token file exists,
is readable by Caddy, or is valid for the zone is the host's, and the first
issuance happens when Caddy starts. It does not move or create the DNS zone.
The real descriptor-to-JSON step is render-core's; this reads its output.

## Sabotage

`sabotage_render_demo_site.py` breaks each gate in a scratch copy and requires
the suite red, then the real copy green. `scripts/test-demo-edge.sh` repeats
three against a real Caddy (`DEMO_EDGE_PROOF_SABOTAGE=exempt-ghost`,
`=narrow-import` and `=drop-upload-guard`); its `=drop-abort` removes the
closing `handle { abort }`.

## Real Caddy

`test_demo_edge_wildcard.py` runs the rendered text through `caddy validate`
and `caddy adapt` in the image built from `services/demo-edge/Dockerfile` and
requires the wildcard to be the only certificate subject (see
`test_demo_edge_wildcard.md`). It runs in `repo-tooling-ci` on every pull
request and fails, rather than skips, there when Docker is missing.

`test_demo_edge_tier2.py` goes further: it runs the same rendered Caddyfile in
a real Caddy against a local ACME CA, with a test-only DNS provider in place of
the Hetzner module, and requires the CA to have seen one order, for the
wildcard, and none for a slot name (see `test_demo_edge_tier2.md`). It has the
same CI rule.

## Installing

`--out` writes unchecked. Only `demo_go_live.py` may place the live
Caddyfile; treat this output as a candidate for its `--caddyfile`.

## Not proven here

The content policy is report-only in the only demo fixture, because nothing in
this renderer supplies a computed script-hash set to render-core.

## Why the members-import refusal is not one literal path

(Moved from a code comment.)

HLD F1: the members import is refused at the edge; the GET (the export)
is the prospect's and stays open behind the gate.

The refusal follows what Ghost resolves, not one literal path. Ghost 6.55.0
(services/api-version-compatibility) accepts `/ghost/api/<version>/admin/...`
for version v2|v3|v4|canary and strips it; express does not require the
trailing slash. So every one of these reaches the import handler:

```text
/ghost/api/admin/members/upload[/]
/ghost/api/{v2,v3,v4,canary}/admin/members/upload[/]
```

The version list is Ghost's and can grow, so any `v<digits>` or `canary`
prefix is refused, and the two matchers in `render_demo_site.py` overlap on purpose. Caddy's `path` matcher cleans and unescapes and is
case-insensitive; a `*` spans any segment(s), so an unknown version prefix is
still caught (it only ever over-refuses a POST, the safe direction).

## Why uploaded active content is refused

(ws#3078.) The strict content policy is `script-src 'self'` plus the theme's
inline-script hashes. `'self'` is the tenant's own origin, and Ghost serves
every file a tenant uploads from that origin, under `/content/files/`,
`/content/images/` and `/content/media/`. So a tenant who uploads `x.js` and
puts `<script src="/content/files/.../x.js">` in a post's HTML card runs
script on the shared demo domain even with the policy enforcing. Measured, not
read: Ghost 6.55.0 (the platform image's digest) accepted `.js .html .css .svg
.xml` through its files endpoint and served each from the tenant origin with
its own active type and no `nosniff`; a headless Chromium behind the enforcing
policy blocked the inline attack and ran the uploaded script
(`csp/gate/csp-regression-gate.sh --sabotage=no-upload-guard`).

- **Refuse, do not serve as a download.** `Content-Disposition: attachment`
  with `nosniff` and the script type kept was tried the same way, and the
  script still ran: a `<script src>` is a subresource load, which ignores the
  disposition. Only a refusal or a changed `Content-Type` stops it, and a
  refusal is the smaller thing to get right. The cost: an SVG image uploaded
  in a demo slot does not display. Putting SVG back needs a per-response
  sandbox policy and a `Content-Type` rewrite; that is a separate story.
- **Two overlapping matchers, as for the members import.** A nested `route`
  makes the prefix and the extension an AND (two `path` lines in one named
  matcher are an OR, measured on Caddy 2.11.4, and a `*` in the middle of a
  glob does not span `/`): the glob matcher cleans `.`, `..`, `//` and
  escapes and ignores case. A `path_regexp` over the path as received covers
  any depth, any case and a trailing slash.
- **Every method, and no policy-mode condition.** Nothing legitimate PUTs or
  DELETEs a file here, and the refusal holds while the policy is report-only.
- **Demo wildcard only.** No customer-domain site renders this; customer
  domains keep their own behaviour.
- **Latent today on a demo as rendered.** render-core renders no verdict
  source for a demo, and the scanning storage adapter then refuses every new
  upload with a 503. The hole opens the moment a verdict source is wired, which
  is why the refusal ships now. The live proof sets the adapter's test-only
  `verdictSource=in-process-fake`; render-core is unchanged.
- **`--print-upload-guard`** prints just this block so the Chromium proof
  imports the rule instead of copying it.

## Why a `data:` picture is refused twice

The picture check is a storage adapter, so it sees uploads only. A picture typed
into page code as `src="data:image/png;base64,..."`, or into a picture field,
is text: Ghost stores it and no adapter sees it. Ghost's source is never changed
for this, so both controls sit in front of it.

**1. The write is refused** (`render_data_picture_refusal`). Caddy's `vars_regexp`
matches `{http.request.body}`, the body after chunking is undone. It covers every
write to any path, so a new Ghost route or field needs no edit.

- **What Ghost would decode and this edge cannot is refused, not passed.** Ghost
  accepts a gzip body and any `utf-*` character set; both answer 415 (measured on
  Ghost 6.85: each stored a picture when sent straight to it). A printable
  character written as a JSON `\u` escape answers 422; no browser writes one.
- **Spellings.** HTML references, CSS escapes and line breaks inside the word
  `data:` are matched. "data:" in prose passes: a match needs the media type, or
  nothing, up to the `;` or `,` that every such address has.
- **An upload form is not matched.** Its bytes go to the storage adapter. Caddy
  joins two `Content-Type` headers with a comma and Ghost reads the first, so a
  value with a comma is not taken for an upload form.
- **The body is put back.** `forward_auth` passes on a copy of the request, so
  reading the body empties the one the slot would get. `request_body { set
  {http.request.body} }` restores it byte for byte; without it every write is a 502.
- **Files Ghost imports** are refused whole on a demo (`DEMO_ADMIN_REFUSALS`), so
  no picture arrives inside a zip. A site that allows import needs its own answer.
- Ghost's editor never saves such an address itself: it stores the text
  `<base64String>` for a picture that has not finished uploading.

**2. The browser draws none.** The write match is a list of spellings, and a list
can miss one. The browser judges the address after every decoding, so
`img-src 'self' https:` blocks a spelling nobody thought of, and a `blob:` too.
It is a header of its own because the rendered policy is report-only until a
theme's script hashes are known, and a browser enforces each policy separately.
The admin is left out: its editor shows a picture as `data:` or `blob:` while it uploads.

What this leaves: a picture written in a spelling the match misses is still in
the page's text and in Ghost's database, undrawn. Script that paints pixels on a
canvas is outside `img-src`; the script policy is what stops that, once enforced.
Two shipped themes use a `data:` picture themselves and lose it on a demo: a
small icon in Episode, and a one-pixel blank in Solo's parallax script.

## Why the Ghost Admin API addresses are a table

`DEMO_ADMIN_REFUSALS` refuses, on every demo, the Admin API addresses that
either destroy the demo or reach outside it: whole-site export and import
(`/db`), CSV post, routes and redirects uploads, custom integrations and their
API keys, webhooks, Ghost fetching an outside address into the site
(`/db/media/inline`), deleting all content, backups, exports, a test message to
Slack, and Stripe Connect. Each row is one address with the methods it names;
a row that names `GET` also refuses `HEAD`, which Ghost answers with the same handler.
Some listed pairs are not routes Ghost has (for example `PUT /integrations`);
they are refused as listed, and the test names them so that a Ghost route
change shows up.

Each row is a matcher pair followed by a 403, after `forward_auth` and before
the slot's upstream, so a refused request never reaches Ghost. Matching is the
same as the members and theme refusals: Caddy's case-insensitive whole-path
`path` glob, with and without a trailing slash, under the plain admin root and
any version prefix, plus a `path_regexp` over the path as received.

The route fixture `ghost-admin-routes-v6.78.0.txt` holds the Ghost routes at the
tag the Dockerfile ships. Refresh it from Ghost's admin routes file at the new
tag when `ARG GHOST_BASE` changes; a new tag is a new file.

Proven on a running Caddy (`AdminRefusalCaddyTests`, in the Docker proofs of
`repo-tooling-ci.yml`): every row, method, version prefix and trailing slash is
refused with 403 and never reaches the Ghost stub; the spellings that
`AdminRefusalCaddyTests.SPELLINGS` names (upper case, doubled slashes, a
percent-encoded letter, a dot segment) are refused too; and the kept-open and
ordinary admin addresses reach the stub. The gate and the upstream are stubs
in the same Caddy config, so the test checks the routing, not Ghost's answer.
