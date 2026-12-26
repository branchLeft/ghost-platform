# RUNBOOK: the broker's deployment on demo1

Scope: this file covers `services/broker`'s release contract and the steps
that are still left by hand for its install and upgrade on the demo host.
The install and upgrade themselves are carried by shared-infra's
`broker_deploy` role in the gated apply. It does not cover:

- bringing demo1 up at all;
- the per-colour systemd unit the wrapper starts and stops, or the uid/dir
  claim records for each slot;
- the demo host's Pulumi stack or firewall.

A step below that depends on one of those lands as a named gap, not a
worked step -- see "Left out, deliberately" at the end.

## Runtime: a bundled single file, not a plain `pnpm install --frozen-lockfile` on the host

`services/broker/package.json` depends on
`@branchleft/ghost-platform-render-core` at an exact published version, which
`pnpm install --frozen-lockfile` fetches from GitHub Packages and which needs
a registry read credential. A host has none, so nothing is installed there.

Instead, `pnpm run bundle` (`esbuild.bundle.mjs`) produces six self-
contained ESM files with render-core (and this package's own modules)
inlined:

- `dist/bundle/broker.mjs` -- the one entrypoint Node runs.
- `dist/bundle/plugins/renderCorePlugin.mjs` -- the real `Renderer` seam.
- `dist/bundle/plugins/dockerImageLoader.mjs` -- the real `ImageLoader`
  seam.
- `dist/bundle/plugins/refusingDrainSource.mjs` -- the final `DrainSource`
  seam: it refuses every poll, because mail is collected from the mail
  queue directly and nothing is handed over through the broker.
- `dist/bundle/plugins/ghostAdminApi.mjs` -- the real `AdminApiClient`. On a
  demo's first build it creates the owner account with a random password
  held only in memory, keeps only that owner's staff access token in the
  slot's private folder under `BROKER_ADMIN_KEY_DIR`, and applies the code
  injection and members support address settings with it. Later builds
  (colour swaps, retries) re-apply them with the stored token. If the
  prospect regenerates the token in their Ghost profile, the next swap is
  refused and the demo stays on its current colour. A reset deletes the
  token. See `src/ghostAdmin/client.md`.
- `dist/bundle/listedImagePush.mjs` -- the listed-image sender (`listedImagePushCli.ts`).
  It is the one file a host needs to send listed site images; run with an
  empty list it prints `{"listed":0}` and exits 0, reading no key and no script.

Each file has no `node_modules` dependency once built: `server.ts#loadPlugin`
reaches the plugin modules through a runtime `import()` of an environment
variable's value, which esbuild cannot inline through, so they are bundled
as separate entrypoints rather than folded into `broker.mjs` itself.

Node itself is a pinned source, not bundled: this package's own `.nvmrc`
(`v26.5.0`) is the version to install, matching what CI and every
contributor's checkout already use.

## Install: carried by shared-infra's `broker_deploy` role

There is no hand install. The shared-infra gated apply of
`ansible/playbooks/demo1.yml` runs the `broker_deploy` role, which does every
first-boot step this file used to list by hand: the pinned Node runtime, the
`broker` account, the state directories, the release directory with the
`current` link, the verify key, `/etc/branchleft/broker.env` from its template,
the sudoers grant, the systemd unit, and the enable, start and status wait.
The companion role `demo1_build` stages the slot wrapper and the other demo
programs. Full list and inputs:
[`broker_deploy` README](https://github.com/branchLeft/shared-infra/blob/main/ansible/roles/broker_deploy/README.md)
(in `shared-infra`, `ansible/roles/broker_deploy/README.md`).

The unit and the env file that run on demo1 are the role's own copies
(`ansible/roles/broker_deploy/files/branchleft-broker.service` and
`templates/broker.env.j2`), not the files in this directory. A change to
`systemd/` here reaches demo1 only after the same change is carried into the
role. The two copies have drifted; see "Left by hand" below.

The verify key file, `/etc/branchleft/broker-verify-key.bin`, is written by the
role as owner `root:broker`, mode 0640, so the broker can read it and never
write it (see `systemd/README.md`, "The verify key"). The env file is root:root
mode 0600 and is never filled by hand.

## Upgrade: carried, not run

An upgrade is a new signed release, then a carry, then the gated apply:

1. Cut the release by a signed tag `broker-vX.Y.Z` (see "Release artifact"
   above). The release workflow builds, signs and attests it.
2. Verify the attestation and the attested commit, as in "Verify, from an
   empty directory" below.
3. Carry it: `ansible/tools/carry_broker_release.py` (see
   `shared-infra` `ansible/tools/README.md`) writes the version, the pins and
   the release files into `broker_deploy`, in one reviewed PR.
4. The gated apply delivers the release into its own `releases/<version>`
   directory, swaps `current` to it, and restarts the unit when the release
   changed. A second apply run must report zero changes.

Rollback: carry the previous version (its pins stay in the role, and its
files stay under `files/releases/`), then let the apply run. Nothing is
edited on the host.

## Left by hand

Every step below is a manual step still left after the gated apply took over
the install. Each names its IAC-1 kind (`docs/infrastructure.md` in
`standards`).

| Step | Who | IAC-1 kind |
| ---- | --- | ---------- |
| Cut a release: the signed tag `broker-vX.Y.Z` on `main` | owner | Not on the IAC-1 list. It is the owner's signature on a release, and no API signs it for the owner, so it stays a human act. |
| Verify a release's attestation before carrying it | owner, before merging the carry PR | Not on the IAC-1 list. It is a review step on a reviewed PR, which the gated apply then delivers. |
| Generate the request-signing key pair, once | owner | Bootstrap class: a one-time key with no API. |
| Save the private half of that key in the password manager | owner | The owner's manual CRED-3 escrow export into the password manager, the IAC-1 kind for escrowed secrets. |
| Set the owner's due-diligence address in the host inputs | owner, by reviewed PR to `ansible/roles/host_inputs/vars/main.yml` | Not a hand step on the host: it is a reviewed PR the gated apply delivers. |
| Carry a broker release into the role | owner-approved PR to `shared-infra` | Not a hand step on the host: it is a reviewed PR the gated apply delivers. |
| Mirror a change to `systemd/` or the env example into the role's copies | PR to `shared-infra` | Not a hand step on the host: it is a reviewed PR the gated apply delivers. Today the copies have drifted and need this. |

**Drift:** `systemd/branchleft-broker.service` and `systemd/broker.env.example`
differ from the role's copies that run on demo1 in three places. The example
keeps `BROKER_TRAFFIC_COUNTER_DIR`, which `stateDirsGolden.test.ts` pins. The
unit's `/run/branchleft` is created by `systemd/branchleft-broker.tmpfiles.conf`
(installed to `/etc/tmpfiles.d/`), not by an `ExecStartPre`: an `ExecStartPre`
runs inside the unit's mount namespace, so it fails with `226/NAMESPACE` before it
can create the path that `ReadWritePaths=` bind-mounts.

## Release artifact and how to verify it

`.github/workflows/broker-release.yml` builds the bundle in CI, signs it and
publishes it as a GitHub Release. This section is the one home of that
contract: the shared-infra `broker_deploy` role consumes it.

**What a release is.** A tag `broker-vX.Y.Z` whose `X.Y.Z` is the `version`
in `services/broker/package.json`, cut as a signed, annotated tag on a commit
on `main`. A tag `vX.Y.Z` or `render-core-vX.Y.Z` never starts the workflow.
There is no manual trigger.
A published release is never replaced; a fix ships as a new version.

**What the tag check is.** Before anything is signed, the release job runs
`release/check_release_tag.py`. It fails closed, and it refuses a tag that is
not:

1. named `broker-vMAJOR.MINOR.PATCH`, nothing more;
2. the same version as `services/broker/package.json`;
3. annotated (a tag object), not a lightweight pointer at a commit;
4. signed, with a signature GitHub itself reports as verified;
5. on a commit that is an ancestor of `origin/main`;
6. on the commit this run built, so a tag moved or re-pushed between the build
   job and the release job is refused.

This is a guard against mistakes, not a control. It runs from the tagged
commit's own copy of the script and the workflow, so a tag on a branch commit
that edits them passes its own check, and the attestation records
`refs/tags/<tag>`, not `main`. Nothing the verifier checks proves the tag is
annotated, on `main`, or the only tag allowed. The controls are the tarball
sha256 pinned in reviewed shared-infra code, and the consumer's check below
that the attested commit is on `main`.

**Why the bytes are the same every time.** `release/pack-release.sh` makes the
tarball deterministic: the same bundle contents give the same bytes whatever
the file times, the owner, the umask or the order the files were written in.
That is what lets a reviewed digest in another repo pin a release, and what
lets a pull request prove the packing without a tag (the workflow packs twice
and compares). Members are the bundle's contents with no leading directory, so
they unpack straight into a release directory. GNU tar is required (`--sort`,
`--mtime`, `--owner`); the script refuses any other tar rather than pack
differently. Tag runs, which sign, install without the pnpm cache; pull
requests and branches keep it.

**The three assets**, each fetchable anonymously, no token:

| Asset                                 | What it is                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `broker-bundle-X.Y.Z.tar.gz`          | `broker.mjs` and `plugins/*.mjs`, no leading directory, deterministic bytes     |
| `broker-bundle-X.Y.Z.tar.gz.sha256`   | `sha256sum` output for the tarball                                              |
| `broker-bundle-X.Y.Z.tar.gz.sigstore.json` | the GitHub artifact attestation (SLSA provenance) for the tarball          |

Unpacked, the tree is what `broker_deploy_bundle_src` already expects.

**Verify, from an empty directory.** Set `VERSION` to the version being
deployed and `PINNED_SHA256` to the digest recorded for it in reviewed code
(the role's pin, not the `.sha256` file from the release):

```bash
set -euo pipefail
TAG="broker-v${VERSION}"
BASE="https://github.com/branchLeft/ghost-platform/releases/download/${TAG}"
curl -fsSLO "${BASE}/broker-bundle-${VERSION}.tar.gz"
curl -fsSLO "${BASE}/broker-bundle-${VERSION}.tar.gz.sigstore.json"
gh attestation trusted-root > trusted_root.jsonl
gh attestation verify "broker-bundle-${VERSION}.tar.gz" \
  --bundle "broker-bundle-${VERSION}.tar.gz.sigstore.json" \
  --repo branchLeft/ghost-platform \
  --signer-workflow branchLeft/ghost-platform/.github/workflows/broker-release.yml \
  --source-ref "refs/tags/${TAG}" \
  --deny-self-hosted-runners \
  --custom-trusted-root trusted_root.jsonl \
  --format json > verified.json
echo "${PINNED_SHA256}  broker-bundle-${VERSION}.tar.gz" | sha256sum --check --strict
```

Both must pass. Change one byte of the tarball and the `gh attestation verify`
line fails: that is the negative control.

**Check the attested commit is on main.** The verify above proves where the
bytes came from, not that the commit is on `main`. Read the source commit the
attestation names from `verified.json` (the certificate's source digest), refuse
anything that is not a 40-character sha before it goes into a URL (the whole
value must match, so a value with a second line is refused), and ask the
GitHub compare API, anonymously, how that commit relates to `main`. The branch
is named in full, `refs/heads/main`, because a bare `main` can resolve to a tag
of that name and the `release tags` ruleset does not stop one being pushed. The
pass condition is `behind` or `identical`. Any other answer (`ahead`,
`diverged`), an empty answer, a failed request or a malformed commit fails the
deploy: it exits 1 and nothing is unpacked or installed.

```bash
set -euo pipefail
SOURCE_COMMIT="$(jq -r '.[0].verificationResult.signature.certificate.sourceRepositoryDigest' verified.json)"
if ! [[ "${SOURCE_COMMIT}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "refusing: the attested source commit '${SOURCE_COMMIT}' is not a 40-hex sha" >&2
  exit 1
fi
STATUS="$(curl -fsS "https://api.github.com/repos/branchLeft/ghost-platform/compare/refs/heads/main...${SOURCE_COMMIT}" | jq -r .status)"
case "${STATUS}" in
  behind | identical) ;;
  *)
    echo "refusing: ${SOURCE_COMMIT} is not on main (compare status '${STATUS}')" >&2
    exit 1
    ;;
esac
```

The compare API is unauthenticated, which allows 60 requests per hour per
address: ample for a deploy.

**Not yet exercised.** Four things here have not been observed and the first
consumer run proves three of them: `gh attestation verify --bundle ... --custom-trusted-root`
working without a logged-in `gh`; `gh attestation trusted-root` working
without a logged-in `gh`; and the JSON field that carries the source digest
(`.[0].verificationResult.signature.certificate.sourceRepositoryDigest` above).
The fourth is that `GITHUB_SHA` on an annotated-tag push is the commit and not
the tag object, which the release workflow passes to the tag check as the commit
being built. If it is the tag object the check fails closed: it refuses every
release and signs nothing, so nothing unsafe ships. The first live tag shows
which it is. If any one behaves differently, this section changes to match what
was observed.

**What this does and does not prove.** The attestation shows the commit the
tag named when the run started, and which workflow run produced the bytes
(`broker-release.yml` at `refs/tags/broker-vX.Y.Z`). It does not show the bytes
are a clean build of that commit, who pushed the tag, or that the tag check
was the one on `main`. The controls are the pinned digest, which makes
reviewed code choose which release deploys, and the check above that the
attested commit is on `main`. This is the same trust in GitHub that
was accepted for merge signatures; moving to a key of
our own later changes only the attest step and the flags above. A `broker-v*`
tag is protected from deletion and update by the `release tags` repository
ruleset; the digest pin is what keeps a moved tag from deploying.

**Install from the release.** Unpack into a new release directory and swap
`current` as in Upgrade above; never unpack over `current/`:

```bash
mkdir "broker-release-${VERSION}"
tar -xzf "broker-bundle-${VERSION}.tar.gz" -C "broker-release-${VERSION}"
```

**Roll back** by pinning the previous version and its digest in the role and
running it again. Older releases stay published, so the previous tarball and
its attestation are still there to verify.

## Proof

`.github/workflows/broker-systemd-boot-ci.yml` boots a real `systemd`
inside a throwaway container (the same "throwaway container, not the
runner's own sudo configuration" reasoning `demo-host-sudoers-ci.yml`
already gives, extended to a real PID 1: this installs a sudoers rule and a
system user, neither of which belongs on whatever runs the build), installs
the bundle, the unit and the sudoers boundary exactly as this runbook's
install steps do, starts the unit under `systemctl`, and:

1. confirms the unit is `active (running)` under real `systemd`, not merely
   that the Node process launched;
2. calls the real `GET /status/0` and checks the JSON body;
3. sends a real signed `POST /reset` (the same Ed25519 scheme
   `test/helpers/signer.ts` uses) and confirms it reaches
   `branchleft_slot.py` through a real `sudo -n` -- the journal is checked
   for an actual `sudo` session opened for root running the wrapper, not
   merely a 200 response. The fixture installs one trivial, real (not
   faked) `branchleft-compose@.service` template as a stand-in for the
   per-colour unit `branchleft_slot.py` starts and stops -- its content and
   delivery are outside this proof -- so the wrapper's own real
   `systemctl stop` calls have something to succeed against.

Everything this proof found by actually booting the unit -- not by reading
the issue or the systemd docs -- is explained in full in `systemd/README.md`,
with a short pointer at each line the finding fixed.

Run locally the same way CI does, from the repo root (the build needs both
`demo-host/provision/` and `services/broker/dist/bundle/` -- run `pnpm run
bundle` in `services/broker` first):

```bash
docker build -f services/broker/test/live/fixtures/systemd-boot/Dockerfile -t branchleft-broker-boot-proof .
docker run -d --name broker-boot-proof --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw branchleft-broker-boot-proof
docker exec broker-boot-proof systemctl is-active branchleft-broker.service
docker exec broker-boot-proof curl -s http://127.0.0.1:8090/status/0
docker exec broker-boot-proof cat /var/lib/branchleft/broker-slots/slots.json   # carries the fixture's seeded leased slot "0"
docker exec broker-boot-proof /opt/branchleft/broker/node/bin/node /opt/branchleft/broker/proof/sign-request.mjs POST /reset '{"slot":"0"}' /opt/branchleft/broker/proof/signing-key.bin http://127.0.0.1:8090
docker exec broker-boot-proof cat /var/lib/branchleft/broker-slots/slots.json   # the leased entry is gone: the write-rename reached the real mount
docker rm -f broker-boot-proof
```

## Left out, deliberately

- **`GET /drain` never hands anything over.** That is final, not a gap:
  the shipped drain source answers `502` and logs that mail is collected
  from the mail queue directly.
- **`BROKER_SLOTS_FILE` writability.** The file and
  its containing directory (`/var/lib/branchleft/broker-slots`, broker-owned
  inside a root-owned parent) are created by the `broker_deploy` role and are in the
  unit's `ReadWritePaths=`, so a real `/reconcile` or
  `/reset` can write it. The shape is `{"slots": []}`
  (`slotsFile.ts#readSlotsFile` reads `parsed.slots` as the array itself,
  not `{}`) -- the boot proof's fixture seeds a real leased entry and
  resets it, so this can't silently regress again. See `systemd/README.md`.
- **`BROKER_SLOT_DIR_BASE` and the wrapper's slot directory.** Fixed: the
  broker writes under `<BROKER_SLOT_DIR_BASE>/demo-<slot>/`, the directory
  the wrapper's `reset` wipes, so a reset clears what a reconcile wrote.
  `reset` also empties the contents of the slot's Ghost data volume and
  content volume (never the adapters volume, and never removing a volume),
  so the next lease starts from a fresh Ghost. It finds the content volume by
  reading the name from the slot's `compose.yml` before emptying the
  directory; `demo-host/provision/branchleft_slot.md` has the detail.
  Both sides are pinned by tests to `demo-host/provision/slot-dirs.golden.json`,
  derived from the sudoers generator's slot table.
