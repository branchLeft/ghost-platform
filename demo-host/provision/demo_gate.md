# demo_gate.py and branchleft-demo-gate.service

## Overview

The demo gate (`services/demo-gate`) is the demo edge's `forward_auth`: one
per host, in the host network namespace on `127.0.0.1:8080`, where
`render_demo_site.py` points the edge's gate upstream. Three files run it:

| File | Installed at |
| --- | --- |
| `branchleft-demo-gate.service` | `/etc/systemd/system/branchleft-demo-gate.service` |
| `demo_gate.py` | `/usr/local/lib/branchleft/demo_gate.py` (root, 0755) |
| `branchleft-demo-gate.tmpfiles` | `/etc/tmpfiles.d/branchleft-demo-gate.conf` |

The unit runs `demo_gate.py run` as root. It checks what it must, then
replaces itself with a foreground `docker run --rm`, so systemd supervises
the gate's own client and `Restart=on-failure` restarts it. The container is
removed before every start and after every stop.

## What it runs

The gate's image, as the slot wrapper named it (`branchleft_slot.md`, "A
loaded image is tagged by the reference the host pins"), with:

- `--pull never`: demo1 reaches no registry, so only the pushed image runs;
- `--network host`, publishing nothing: the gate binds `LISTEN_HOST=127.0.0.1`
  itself, `PORT=8080`, and trusts `GATE_TRUSTED_PROXIES=127.0.0.1`, the
  edge's own address. All three are held to `render_gate_environment`;
- `--user 1000:1000` (the image's own user), `--read-only`, `--cap-drop ALL`,
  `no-new-privileges`, a pid and memory limit;
- four bind mounts and nothing else of the host (see below);
- `GATE_SIGNING_KEY_FILE`, `GATE_SLOTS_FILE`, `GATE_LEASE_DIR` and
  `GATE_TRAFFIC_COUNTER_DIR` naming them.
- Signing in from the portal is on only where `GATE_PORTAL_SIGN_IN_URL` is set in
  `/etc/branchleft/demo-gate.sign-in.env`, the unit's second, optional `EnvironmentFile=-`
  (not `demo-gate.image.env`, which the slot wrapper accepts as one line only): the runner then mounts
  `/var/lib/branchleft/demo-gate/invites` (the record of spent links, mode 0700) and passes
  both settings. Unset, `/__gate/start` and `/__gate/enter` answer 404 and the passphrase form
  is the only way in. Each demo's own key comes from its slots entry (`arrivalPublicKey`,
  written by the broker when the demo's break-glass is enabled).
- `GATE_TRIAL_PAGE_URL`, only when the launcher's own environment sets it to a
  non-empty value. Unset, it is not passed and the gate's notices are as before;
  the gate itself checks the value and refuses to start on a bad one.

## Reading the broker's files: the broker's group, mounted narrowly

The gate reads two things the broker writes: the slots file
(`/var/lib/branchleft/broker-slots/slots.json`) and the slot's lease record
(`/var/lib/branchleft-broker/lease/`). Both are `broker:broker` 0640 (the
lease record since broker 0.2.2). The gate gets read access by one
supplementary group, the broker's (`--group-add <gid of broker>`, looked up
when it starts), and the narrowing is in the mounts, not the group:

- the slots directory and the lease directory are mounted **read-only**, at
  their host paths, so the gate can never write either, whatever its group;
- nothing else the broker's group can read is mounted: not its state
  directory, the drain flags, the image upload area or the verify key. In the
  slots directory, the per-slot admin key folder is the broker's own 0700, so
  the group gives no way into it.

A dedicated group would need the broker to create its files under a second
group; the broker's own group, behind read-only mounts of exactly these two
directories, gives the same reach with no change to how the broker writes.
The slots directory, not the file, is mounted because the broker replaces the
file by rename, which a file bind mount would not follow.

## The traffic counter

The gate counts admitted requests per slot in
`/var/lib/branchleft/demo-gate/traffic`, mounted read-write; the broker's
pre-stop check reads the same directory (`BROKER_TRAFFIC_COUNTER_DIR`) and
never writes it. The tmpfiles entry makes it, owned by uid 1000, 0755, so it
exists before either service starts: under `ProtectSystem=strict` the broker
could not create it. `state-dirs.golden.json` names it once
(`gateTrafficCounterDir`), with the lease directory (`brokerLeaseDir`); the
broker's env template and this launcher are both tested against it.

## The signing key: the owner's decision

The cookie-signing key is `/etc/branchleft/demo-gate/signing.key`. Where it
comes from is the owner's decision; nothing here makes, fetches or places
it. The tmpfiles entry makes only the empty, root-owned directory. Until a key
is there the gate does not start:

- the unit's `AssertPathExists=` fails the start when the file is missing;
- `demo_gate.py` refuses, starting nothing, unless the file is a regular file
  (not a symlink), owned by uid 1000, mode exactly 0400, at least 32 bytes
  (the gate's own minimum), in a root-owned directory no one else can write.

The key is mounted read-only, file alone, at the same path. It is never read
by the launcher, and never passed in the environment.

## The pinned image

`/etc/branchleft/demo-gate.image.env` holds one line,
`DEMO_GATE_IMAGE=branchleft/demo-gate@sha256:<64 hex>`, written by the host
role (the line the broker's gate push CLI prints). It is the unit's
`EnvironmentFile=` and an `AssertPathExists=`. `demo_gate.py` refuses any
other value of `DEMO_GATE_IMAGE`, a tag or another name included, and checks
the value systemd put in its environment, which is the one `docker run` is
given. The order on a host: the pin, then the signed push (which the wrapper
then names after the gate), then a restart of this unit.

## What it does not do

It does not load or pull the image, does not write the pin file, and makes no
key. A refusal exits 1 with one line on stderr; with no gate running, the edge
answers every demo request with an error, which is the safe state.
