# The broker's systemd unit: what a real boot found

Everything below was found by actually booting `branchleft-broker.service`
under a real `systemd` (`test/live/fixtures/systemd-boot/`,
`.github/workflows/broker-systemd-boot-ci.yml`), not by reading `systemd.exec(5)`
or `sudo(8)` alone. Short pointers to this file sit beside the line each
finding fixed; the reasoning lives here once.

## `no_new_privs` is forced by more than `NoNewPrivileges=`

The unit's `sudo -n` call into `branchleft_slot.py` needs the kernel to
honour `sudo`'s setuid-root bit on exec, which the kernel's own
`no_new_privs` process bit blocks outright once set — and, on a non-root
`User=` with no capabilities, installing a seccomp filter requires that bit
(`seccomp(2)`: `CAP_SYS_ADMIN` is the only way around it). So **any
directive the kernel implements via a seccomp filter forces `no_new_privs`
regardless of what `NoNewPrivileges=` is configured to**, invisibly:
`systemctl show -p NoNewPrivileges` keeps reporting the unit's own setting
correctly; only `/proc/<pid>/status`'s `NoNewPrivs` on the running process
shows the kernel's real state.

Tested individually against a real boot: `SystemCallFilter=`,
`SystemCallArchitectures=`, `RestrictAddressFamilies=`,
`RestrictNamespaces=`, `RestrictRealtime=`, `LockPersonality=`,
`RestrictSUIDSGID=`, `MemoryDenyWriteExecute=`, `ProtectClock=`,
`ProtectKernelTunables=`, `ProtectKernelModules=`, `ProtectKernelLogs=` and
`ProtectHostname=` all forced it, and are absent from the unit as a result.
`unitFileNoNewPrivileges.test.ts` asserts none of them are set, rather than
only the literal `NoNewPrivileges=no` line, so re-adding any one of them
fails the suite even though the literal line would still read `no`.

`CapabilityBoundingSet=` (narrowed to empty) is absent for a different
reason: a setuid-root exec (`capabilities(7)`) grants the new process
capabilities out of the *calling* process's own bounding set, not just the
target file's, so narrowing it here would cap what `branchleft-slot` itself
can hold as root even though `sudo`'s own grant already scoped what it may
run.

What remains — `ProtectSystem`, `ProtectHome`, `PrivateTmp`,
`ProtectControlGroups`, `ProtectProc`, `UMask`, `StateDirectory`,
`ReadWritePaths`, `ReadOnlyPaths` — was each tested individually and
confirmed not to set `no_new_privs`; a real signed `POST /reset` reaches
`branchleft_slot.py` through `sudo -n` and gets a real reply with all of
them applied together.

## `--preserve-symlinks-main`

the operational runbook's upgrade step swaps the `current` symlink to a
new release directory rather than overwriting files in place, so a request
in flight never sees half-written files. That is only safe with
`--preserve-symlinks-main`: without it, `server.ts`'s own
`import.meta.url === pathToFileURL(process.argv[1]).href` check is false,
because Node resolves `import.meta.url` through the symlink to its target
under `releases/<release>/` but never re-resolves `argv[1]`. `main()`
silently never runs — the unit exits `0/SUCCESS` in under two seconds, no
log line, nothing listening, and `Restart=on-failure` does not fire on a
clean exit. `unitFileExecStart.test.ts` proves the flag is both present and
ahead of the entrypoint path (Node treats the first non-flag argument as
the script to run).

## The verify key: `root:broker 0640`, not `broker:broker 0600`

`config.ts#loadConfig`'s `readFileSync` opens `BROKER_VERIFY_KEY_FILE`
directly from the unprivileged broker process, unlike `broker.env` (read by
systemd-as-root on the process's behalf via `EnvironmentFile=`), so the
`broker` account needs *read* access. It does not need *write* access —
nothing in this codebase ever writes that file after install — so `root:broker
0640` gives the account group-read without giving the broker process (or
anything that compromises it) the ability to replace its own request-signing
trust anchor. `ReadOnlyPaths=/etc/branchleft/broker-verify-key.bin
/etc/branchleft/broker.env /opt/branchleft/broker` restores the mount-level
protection `ProtectSystem=strict` would otherwise give these paths before
`ReadWritePaths=/etc/branchleft` widened the whole directory — the deeper,
more specific path wins inside a `ReadWritePaths` entry, and neither the
broker nor the wrapper ever writes any of the three.

## `/etc/branchleft` and `/var/lib/branchleft/broker-slots` are writable

`ProtectSystem=strict`'s read-only mount applies to this unit's whole
process tree, including the `sudo`-elevated `branchleft_slot.py` it execs —
a mount namespace is inherited across exec regardless of which UID is now
running in it. Two real, independent writes need this:

- `branchleft_slot.py`'s `reset` removes each colour's
  `/etc/branchleft/<slot>-<colour>.env` as part of tearing a slot down —
  without `/etc/branchleft` in `ReadWritePaths`, that `unlink()` fails with
  `Read-only file system` even though the wrapper is, by that point,
  genuinely running as root.
- `BROKER_SLOTS_FILE` (`/var/lib/branchleft/broker-slots/slots.json`) is written
  directly by the unprivileged broker process itself
  (`writeLeaseAndHash`/`clearLeaseAndHash`, atomically: a temp file into the
  same directory, then a rename), so both the file and its containing
  directory need to be broker-writable. `/var/lib/branchleft` itself stays
  root-owned and read-only to the unit: the health router's directory sits
  beside the slots directory, and the broker must not be able to rename it.
  Missed on the first boot proof
  because that proof's fixture seeded an *empty* `{"slots": []}`:
  `removeSlotEntry` skips the write entirely when nothing matches, so a
  reset against an empty slots file never touches the mount at all. The
  fixture now seeds a real leased slot "0" and the proof resets it, so a
  regression here fails loudly again.

## `/var/lib/branchleft/demo-occupancy` is writable

`branchleft_slot.py` writes its occupancy records under `OCCUPANCY_DIR`
(`/var/lib/branchleft/demo-occupancy`, root 0700). The unit lists that exact
path in `ReadWritePaths=`, never its parent. The directory must exist before
the unit's mount namespace is built, so it is created at host build by the
`broker_deploy` role and, in the boot proof, by the fixture's `RUN` block.

## `/var/lib/docker/volumes` is writable

The same inherited mount namespace (see the section above) makes every path
outside `ReadWritePaths=` read-only to the sudo-elevated wrapper, root or not.
`branchleft_slot.py`'s `reset` empties each tenant volume's `_data` directory
under `DOCKER_VOLUME_ROOT` (`/var/lib/docker/volumes`). Without that path in
`ReadWritePaths=` the first `unlink` of a file in a volume fails, and the
broker journal shows:

```
branchleft-slot: [Errno 30] Read-only file system: '<file name in the volume>'
```

The name in the message is the directory entry being removed, relative to an
open directory descriptor, so it reads like a relative path. It is not a
working-directory write, and the wrapper's code is not at fault.

- **Only the volumes directory.** `/var/lib/docker` itself stays read-only:
  it holds the engine's images, containers and state, which the broker has no
  reason to reach. `state-dirs.golden.json` pins the path
  (`dockerVolumeRoot`) against the wrapper's constant, and
  `stateDirsGolden.test.ts` fails if the unit does not list it or lists
  `/var/lib/docker` or any parent of it.
- **Filesystem permissions still bind the unprivileged broker.** This widens
  the mount namespace only. The broker process runs as `broker` and cannot
  write the root-owned volume directories; only the wrapper, run as root
  through `sudo -n`, can.
- **The path must exist**, or the unit fails to start with `226/NAMESPACE`.
  the operational runbook (kept privately) step 5 creates it, and the boot-proof fixture's
  Dockerfile does the same.
- **Missed on the first boot proof** for the same reason as the slots file:
  the fixture seeds no volume content, so a reset in CI never unlinks
  anything under the volume root. Seeding a volume and proving the reset
  empties it is tracked as a follow-up.

## `UMask=0022`, not `0077`

`UMask=` is a process attribute, not an environment variable, so `sudo`'s
`env_reset` does not touch it — the unit's `UMask=` is inherited straight
through `sudo -n` into `branchleft_slot.py`. Two of this codebase's own
`writeFileAtomic` call sites pass an explicit mode wider than owner-only —
`slotsFile.ts` (`0640`, the shared file `services/demo-gate` also reads) and
`drainFlag.ts` (`0644`) — and a `0077` umask silently strips those back to
`0600` (`mode & ~umask`), the exact silent narrowing this project doesn't
want. `0022` leaves both untouched. The same inheritance means the
wrapper's own directory-recreation (`recreate_empty_dir`) stops being forced
to `0700` regardless of what it asks for.

## `IPAddressDeny=any` / `IPAddressAllow=localhost`, `PrivateIPC=yes`, `RemoveIPC=yes`

Added on the same reasoning as the directives above — none of the three
uses a seccomp filter (cgroup-BPF for the address filter, a private IPC
namespace for the other two), so none should force `no_new_privs`, and
`sudo -n` execing a local root process needs neither non-loopback network
access nor System V/POSIX IPC.
