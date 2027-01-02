# Changelog

All notable changes to the broker release bundle (`broker-vX.Y.Z`, built from
`services/broker`) are recorded here.

## 0.3.1

### Patch Changes

- bb50cdc: A failed trial's place is released once its slot reads free. A slot that is not free is left as it is, logged, and held for a person.
- c274bba: Trial pictures: a trusted-pictures trial site renders the trusted-pictures verdict, and a picture over the byte or pixel limit is declined before storage.

## 0.3.0

### Minor Changes

- 546edde: A demo's description may carry `siteTitle`, and its site opens with that title instead of the placeholder. A worker must not send it until this broker is running: an older one refuses the field.

### Patch Changes

- 42ad21b: The lifecycle pass grants a recorded trial extension request once, for a running demo.
- 6effe7e: A running demo can be given its break-glass key with its data and passphrase unchanged, and `BROKER_BREAK_GLASS_IMAGES` names the site images that carry the sign-in adapter.

## 0.2.7

### Patch Changes

- 9f1d38c: The lifecycle pass grants a recorded trial extension request once, for a running demo.
- ba80380: Trusted pictures: a trial whose owner is on the approved list is provisioned with the `trusted-pictures` verdict source (images only). Every other trial, and an unset or empty list, is provisioned as before.

## 0.2.6

### Patch Changes

- 6610d52: The slots file records each demo's arrival public key, so the demo gate checks every arrival link with that demo's own key.
- e1ef47c: A demo's description carries a break-glass key when the lifecycle worker is given one; with none it says `disabled`, as before.
- de083b2: Demo-edge image push module, mirroring the sidecar push.
- f21fec2: The broker builds with render-core 0.16.0. Demo slot files gain the settings render-core added since 0.11.0.
- e65b825: The lifecycle pass begins and admits each saved trial request, so a request no longer waits unstarted.

## 0.2.5

### Patch Changes

- 24cbfa8: The broker has a control-plane demo stop: it freezes and records custody of a demo slot before any reset, and nothing calls it yet.
- d99a460: Exports the demo stop worker (`ghost-platform-broker/demo-stop`) so the portal's stop pass can run it.
- 943cecf: The lifecycle heartbeat gains a free-slot gauge: how many candidate demo slots no demo holds when the pass ends.
- 336e6e7: The lifecycle heartbeat's unhealthy-slot count counts only slots the broker shows as broken (phase error, or running and not healthy, or no usable answer). A free slot is not counted.
- 4f09804: The broker takes the provisioning controller's key as a second, route-specific key (`BROKER_PROMOTION_VERIFY_KEY_FILE`), accepted on the promotion routes `POST /demo-drain` and `POST /demo-undrain` only. The main key is unchanged; unset, nothing changes.
- d99a460: The expiry reaper takes the stop lock as well as the build lock, so a purge never frees a slot a stop is about to reset; a sweep that finds either lock held is skipped.
- 8b27df5: A visitor's accent colour and description are written on a first build only, and the site choices are offered from the first build.

## 0.2.4

### Patch Changes

- 5c07cf3: A newly built site's About page is titled "About" and reads "This site is new. This page has not been written yet." A publisher's own About page is never replaced.
- 7b2fcab: The listed-image sender is one file in the broker release, so a host can install it by checksum.
- a4f706f: `/status` on an unclaimed demo slot answers from a probe of what a claim would render, and fails closed when the probe cannot answer.
- 3e34be4: A trial's arrival mail can go to the customer's own address, for the addresses the worker is told to accept; told nothing, no real address is mailed.
- d80e72e: The lifecycle worker and the reaper give a cleared trial place to the longest-waiting request at once.

## 0.2.3

### Patch Changes

- fb356ed: A newly built site's tagline and its X and Facebook links are set blank instead of Ghost's defaults. Existing sites are not changed.
- 7ae09ce: The demo kill path writes its custody record before any reset: freeze, then custody, then reset. Nothing calls it yet.
- 7ae09ce: The first trial slot is built with no member cap and no staff cap.
- 7ae09ce: A demo slot whose freeze after a match did not take is never reset while that freeze is owed: the broker keeps a record of it on disk, refuses every reset while it stands, and retries the freeze on a fixed pause until a confirmed detach clears it.
- df8560a: A new trial site's first build now deletes Ghost's "Coming soon" post and sets its About page to the owner's placeholders.

## 0.2.2

**The demo gate can be delivered to a demo host and read what it needs there.**

- **Changed (broker):** a slot's lease record is written `0640`, not `0600`,
  like the slots file, so the demo gate can read it through the broker's
  group. A record written by an earlier release stays `0600` until the slot's
  next lease.
- **Changed (env template):** `BROKER_TRAFFIC_COUNTER_DIR` names the demo
  gate's traffic counter, `/var/lib/branchleft/demo-gate/traffic`, so the
  pre-stop check reads real traffic instead of refusing every stop. The
  directory must exist before the broker starts (the gate's tmpfiles.d entry
  makes it); the broker only reads it.
- **Added (control-plane push CLI, not in the bundle):** `pushDemoGate` and
  `controlPlaneGatePushCli.ts`, the demo gate's call site for
  `controlPlaneImagePush`, accepting only `demo-gate-image.yml`'s
  attestation and printing the bare-name pin line
  `DEMO_GATE_IMAGE=branchleft/demo-gate@sha256:...`.

## 0.2.1

**A slow image push is no longer answered 408, and a push can no longer crash the control-plane CLI.**

- **Fix (broker):** the server no longer uses Node's whole-request
  `requestTimeout` (at most 130 s), which answered 408 to a docker-save tar that
  was still arriving over a slow tunnel. `POST /image` is now cut off only after
  60 s without a byte; every other route keeps the whole-request limit, and
  `headersTimeout` is unchanged.
- **Fix (control-plane push CLI, not in the bundle):** the upload body is read
  from the file directly instead of through `Readable.toWeb`, which threw an
  uncaught `Controller is already closed` when fetch cancelled the body early.

## 0.2.0

**The broker can freeze a slot's evidence and push images to a host.**

- **Additive:** `POST /freeze` is the only writer of the held-evidence marker.
  It records the slot `detaching` with evidence `frozen` before any side
  effect, revokes the slot's lease, gate hash, drain flags and Ghost access
  key, then runs the new sudoers-wrapped `detach` verb, which moves the slot's
  whole held set into the held area, seals, hashes and verifies it. Only a
  receipt that parses and names the slot records evidence `detached` and moves
  the slot to `error`, which is what lets a later `POST /reset` through. It is
  idempotent and resumes a slot left `detaching`. A 503 leaves the slot
  `detaching`, so every reset stays refused until a freeze completes.
- **Additive:** `POST /reset` answers a 409 with a `reason` (`locked` or
  `held-evidence`) so a caller tells "retry later" from "never retry, page"
  without reading the message. `GET /status` carries an `evidence` field
  (`absent`, `frozen` or `detached`); a client that validates the response
  against the old schema must accept it.
- **Additive:** control-plane call sites push the demo drain sidecar image,
  the demo slot Ghost image and a pinned-by-digest image to a host, as
  `controlPlaneSidecarPush`, `controlPlaneSlotImagePush` and
  `controlPlaneImagePush`, each with a command-line entry point.
- **Additive:** the descriptor's `mail` spec accepts an optional `route`
  (`{ primary: "mx1" | "sweego", sweegoAllowance?: integer }`), carried on the
  collector's drain target. Absent means `mx1`. The pairing rules stay in the
  render core's validator.
- **Additive:** the signed-request check is one function, `checkRequest`,
  that returns a fixed refusal code, and `signedRequestScheme` exports what
  another process may bundle. The verdict host builds its check from it
  instead of a hand-written port. The broker's own answers and the wire
  scheme are unchanged.
- **Fixed:** an image push whose deadline fires during the response body read
  is thrown as the deadline error, not reported as a status that never
  arrived.
- **Fixed:** an image push whose 2xx body cannot be read or parsed is thrown,
  not reported `ok: true`, because the receiver may or may not have loaded the
  image. A 3xx is now a refusal and is no longer followed.
- **Fixed:** `GET /status` names the live colour when it asks the slot's
  health router, so `healthy` describes the running colour and never the idle
  one.
- **Changed:** the default slot health port base is 10100, not 9100, which
  node_exporter holds. A host that sets `BROKER_HEALTH_PORT_BASE` is
  unaffected.
- **Changed:** the unit may write `/var/lib/docker/volumes` (the slot reset
  empties tenant volumes there), and `BROKER_WRAPPER_DETACH_TIMEOUT_MS`
  (default 600000, at most 3600000) bounds `detach`, which hashes a whole
  tenancy.
- **Changed:** the bundle builds against the published
  `@branchleft/ghost-platform-render-core` 0.4.0 instead of a local link.
- **Docs:** `RUNBOOK-broker-deploy.md` creates `broker.env` only when absent,
  pins the first-boot commit, and names the platform zone in the env template.

## 0.1.0

The first release: the reconcile, reset, status and drain endpoints, the
sudoers-wrapped slot wrapper as the only path to root, and the signed-request
scheme in front of every side effect, packed as a signed, attested bundle.
