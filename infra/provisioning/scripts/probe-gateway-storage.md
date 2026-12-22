# probe-gateway-storage.py

The narrative behind `probe-gateway-storage.py`, moved out of the code.

**Read before running anything.** This program writes to the storage supplier. It reads
both throwaway buckets first: with the bucket's own key it reads the bucket policy and one
page of 100 keys of each bucket, and it reads back what it wrote. With the fence key it
lists the service root once, which names that key's project number. It sends unsigned
requests to the bucket (one unsigned GET and one unsigned list), and it looks up the
endpoint's IPv6 addresses in DNS.

It writes test objects into each of the two throwaway buckets, under a per-run prefix
`gw-probe-<id>/`: small objects of a few hundred bytes to 4 KiB, and one 1 MB object. At each
location it also starts a multipart upload (a 5 MiB part and a 1 KiB part). During the fence
probe it writes one bucket policy in each bucket. It removes what it wrote: its own keys
under that prefix, its multipart uploads, and the bucket policy only if the policy read back
is the one it wrote. It never deletes a bucket. It refuses to write at all if a bucket
already has a bucket policy or holds any key outside its prefix.

**If a run dies, nothing is cleaned up.** Closing the terminal or killing the process skips
the cleanup step. What can stay behind is the bucket policy (if the fence probe had written
it), objects under the run's prefix, and unfinished multipart uploads. The run's id is
printed only at the very end, so after a dead run you may not be able to name the prefix.
The next run then stops at its preflight with exit status 3 and writes nothing, because it
finds the old policy or the old keys outside its new prefix. Do not change the value. In the
supplier's console, delete the bucket policy and the objects in both buckets, and abort any
unfinished multipart upload; or make two new throwaway buckets. Then run again.

## What it is for

The storage gateway re-signs what it forwards to the object storage backend. Several
questions about how the backend treats those requests were never measured. This program
asks them of a throwaway bucket in two locations: the one under test (the target) and a
second one (the control). It prints one line per probe per location, then one comparison
line per probe.

It is run by hand. It makes no change to anything but the two throwaway buckets, and a run
that finishes removes what it knows it wrote before it exits. A run that is killed removes
nothing: see "If a run dies" above.

## The run command

One run executes all six probes at both locations. The program has no option that picks
one probe; a run always does all six, and `limit-counting` always reports `INCONCLUSIVE`.

Run it from the root of a checkout of `ghost-platform` at `main`, with the system Python
(`/usr/bin/python3`, 3.9). Make the two buckets first, in the console, as described under
"Which buckets it will touch". Paste each block below on its own. A block with `read` waits
for you to type; type the value, press Return, and only then paste the next block.

Step 0, the checkout. Paste this block alone, then type the full path to the root of your
`ghost-platform` checkout (starting with `/`; a `~` typed here is not expanded), then press
Return:

```
read -r GW_PROBE_CHECKOUT
```

Then paste this block alone. It moves into that checkout, fetches main from the remote, and
shows the branch and both commits. Good: the branch line reads `refs/heads/main`, the two
commit ids are the same, and the status line reads `## main...origin/main` with nothing after
it and no changed files. Anything else, stop and fix the checkout before going on:

```
cd "$GW_PROBE_CHECKOUT" && git fetch -q origin main && git symbolic-ref HEAD && git rev-parse HEAD origin/main && git status -sb
```

Step 1, the account and the script's place. Paste this block alone:

```
whoami && ls infra/provisioning/scripts/probe-gateway-storage.py
```

Good: your user name, then the path printed back. If `ls` says there is no such file, the
checkout in step 0 is wrong; stop and fix it.

Step 2, the two locations (names from the repo, not secret). Paste this block alone:

```
export GW_PROBE_TARGET_LOCATION=nbg1 && export GW_PROBE_CONTROL_LOCATION=fsn1
```

Step 3, the endpoints and bucket names. Each is a `read` of one line, so paste each block
alone and type the value when it waits.

3a. Type the storage endpoint host the supplier gives for nbg1 (this page does not hold
it), then press Return. Paste this block alone:

```
read -r GW_PROBE_TARGET_ENDPOINT && export GW_PROBE_TARGET_ENDPOINT
```

3b. Type the storage endpoint host the supplier gives for fsn1, then press Return. Paste
this block alone:

```
read -r GW_PROBE_CONTROL_ENDPOINT && export GW_PROBE_CONTROL_ENDPOINT
```

3c. Type the name of the nbg1 throwaway bucket you made in the console; it starts
`branchleft-gw-probe-`. Then press Return. Paste this block alone:

```
read -r GW_PROBE_TARGET_BUCKET && export GW_PROBE_TARGET_BUCKET
```

3d. Type the name of the fsn1 throwaway bucket you made in the console; it starts
`branchleft-gw-probe-`. Then press Return. Paste this block alone:

```
read -r GW_PROBE_CONTROL_BUCKET && export GW_PROBE_CONTROL_BUCKET
```

Step 4, the two keys. The owner key is the bucket's own project key; the fence key is the
key from the separate key-only project. This page does not say where either is kept. A key id is
typed as plain text. A secret is typed without showing on screen, then checked by its
length only, so you can see it arrived without seeing it.

4a. Type the owner key id, then press Return. Paste this block alone:

```
read -r GW_PROBE_OWNER_KEY_ID && export GW_PROBE_OWNER_KEY_ID
```

4b. Type the owner secret (nothing shows as you type), then press Return. Paste this block
alone:

```
read -rs GW_PROBE_OWNER_SECRET && export GW_PROBE_OWNER_SECRET
```

4c. Then paste this block alone. It prints a number, the length of the owner secret. If it
prints 0, the secret did not arrive: go back to 4b.

```
echo ${#GW_PROBE_OWNER_SECRET}
```

4d. Type the fence key id, then press Return. Paste this block alone:

```
read -r GW_PROBE_FENCE_KEY_ID && export GW_PROBE_FENCE_KEY_ID
```

4e. Type the fence secret (nothing shows as you type), then press Return. Paste this block
alone:

```
read -rs GW_PROBE_FENCE_SECRET && export GW_PROBE_FENCE_SECRET
```

4f. Then paste this block alone. It prints the length of the fence secret; 0 means it did
not arrive, so go back to 4e.

```
echo ${#GW_PROBE_FENCE_SECRET}
```

Step 5, the run. It takes several minutes: the fence probe waits up to five minutes for the
policy to take effect at each location, and the two locations run side by side. Paste this
one command alone:

```
/usr/bin/python3 infra/provisioning/scripts/probe-gateway-storage.py \
  --target-endpoint-env GW_PROBE_TARGET_ENDPOINT \
  --target-location-env GW_PROBE_TARGET_LOCATION \
  --target-bucket-env GW_PROBE_TARGET_BUCKET \
  --control-endpoint-env GW_PROBE_CONTROL_ENDPOINT \
  --control-location-env GW_PROBE_CONTROL_LOCATION \
  --control-bucket-env GW_PROBE_CONTROL_BUCKET \
  --owner-key-id-env GW_PROBE_OWNER_KEY_ID \
  --owner-secret-env GW_PROBE_OWNER_SECRET \
  --fence-key-id-env GW_PROBE_FENCE_KEY_ID \
  --fence-secret-env GW_PROBE_FENCE_SECRET; echo "exit status: $?"
```

The last line printed is `exit status:` and a number. This page explains 0, 2 and 3. Keep
that line with the output.

Good output: a line `started nbg1` and `started fsn1` on the error stream, then one line
`run <id> target=nbg1 control=fsn1`, then twelve probe lines (`<location> <probe> <VERDICT>:
<reason>`), six `compare` lines, and two `cleanup` lines. The two results you read are the
`upload-no-crc32` and `ipv6` lines at each location. A `PASS` or `FAIL` is a measurement;
`INCONCLUSIVE` is not a pass. A `cleanup` line that says `removed N, not removed 0` means
every object and bucket policy the run knows it wrote was deleted. It does not prove that
nothing was left. Four things can stay behind while the count reads 0:

1. An upload that timed out on our side but was stored. The run never registers it for
   removal.
2. A bucket policy write that timed out but took effect. The run has no cleanup for it.
3. A multipart upload whose final step timed out but completed. The run then aborts it, the
   supplier answers not found, and the run counts it as removed.
4. A write the run abandons on purpose, which can land after its own delete.

So the count alone is not the check. Do the console check described after this run.

Failure: a line starting `refused:` names the option that was wrong and says nothing was
written. Exit code 2 means a value is missing or malformed: fix the value and run again from
step 3. Exit code 3 means the check before any write refused a bucket, and nothing was
written. Read the reason on the `refused:` line. If it says the bucket's policy could not be
read or the bucket could not be listed, a key, a secret or an endpoint is wrong: fix the
value and run again from step 3. If it says the bucket is not clean (it holds a bucket
policy or keys outside a new prefix), read "If a run dies" at the top of this page. Any other
exit code, or a traceback, is not expected: stop, keep the output, and do not run it again.

Cleanup, in the supplier's console, in both buckets. The program does not delete buckets.
Look for three things: anything under `gw-probe-<id>/` (the id is on the `run` line, or on
the dead run's prefix), any bucket policy, and any unfinished multipart upload. Each one you
find was left behind: delete it. When you are finished, delete the two throwaway buckets.

Then paste this block alone. It unsets every variable this page had you read or export. The
two secrets would otherwise stay in this terminal's environment. Closing the terminal also
clears them.

```sh
unset GW_PROBE_CHECKOUT GW_PROBE_TARGET_LOCATION GW_PROBE_CONTROL_LOCATION GW_PROBE_TARGET_ENDPOINT GW_PROBE_CONTROL_ENDPOINT GW_PROBE_TARGET_BUCKET GW_PROBE_CONTROL_BUCKET GW_PROBE_OWNER_KEY_ID GW_PROBE_OWNER_SECRET GW_PROBE_FENCE_KEY_ID GW_PROBE_FENCE_SECRET
```

## Which buckets it will touch

Only a bucket made for it. Three guards, in order, each before the first write:

1. **Marker.** A bucket name must start with `branchleft-gw-probe-` (the same style as the
   lifecycle probe's `branchleft-lifecycle-probe-`). Any other name is refused at start
   with exit code 2 and a message naming the option, never the value. Create the two
   buckets under that prefix in the console, and delete them there afterwards.
2. **Clean bucket.** With the bucket's own key, the program reads the bucket policy and one
   bounded page (100 keys) of the listing. It refuses with exit code 3, and has then made
   no write at either location, if the bucket already has a policy, if the policy cannot
   be read (not assumed absent), if any key lies outside this run's own `gw-probe-<id>/`
   prefix, or if the page is cut short. The owner key therefore needs permission to read
   the policy and list the bucket.
3. **Own policy only.** The `allow-fence` probe reads the policy again immediately before
   it writes one, and does not write if any policy has appeared. It records the document
   it wrote. Cleanup deletes the bucket policy only if the policy read back is that
   document (key order and one-versus-many wording ignored); otherwise it leaves it and
   names `bucket policy` as not removed.

The program runs under the system `/usr/bin/python3` (3.9 on the owner's Mac), so it uses
nothing newer than 3.9; a test checks this.

## Inputs and what is never shown

Every option takes the NAME of an environment variable. The values (endpoint, location,
bucket, and the access key id and secret of two keys) are read from the environment. No
value goes on a command line, into a file, or into output:

- an argument that is not a plausible variable name is refused without being echoed;
- a refusal names the option, never the value;
- every line is passed through a redactor that replaces each endpoint, bucket, key id and
  secret with a marker, and a probe that raises is reported by exception type and a
  redacted message;
- the credential objects hide their fields from `repr`.

The two keys belong to two different projects. The owner key is the bucket's own project
key. The fence key is a key in a separate, key-only project.

## Verdicts

Each probe ends in one of three verdicts, for one location:

- `PASS`: the backend answered the probed operation, and every control the probe ran
  first behaved as it must.
- `FAIL`: the backend answered, the controls held, and the answer is the unwanted one.
- `INCONCLUSIVE`: a control failed, a call got no usable answer, or the answer could come
  from something other than the property. It is never reported as a pass.

Controls come before probes: a denial means nothing until something has shown the key
works at all.

## The probes

`head-missing`. The owner key writes an object and lists the bucket (so it holds
`ListBucket`), then a `HEAD` of a present object must be 200 before a `HEAD` of a missing
object is read. 404 passes; 403 fails.

`upload-no-crc32`. A single upload with Ghost's CRC32 checksum header is the control. A
single upload without it, then a three-step multipart upload without it (create, two
parts, complete), are the probe. The object is read back and compared by digest. If no
upload is accepted either way the verdict is inconclusive; if the control is accepted and
the plain upload is not, it fails.

`allow-fence`. The fence key must be refused before any policy exists (otherwise an Allow
cannot be shown to be what admits it). The owner key then applies a policy with one Allow
naming the fence key's principal only, and the program polls the fence key's write until
it is admitted or the dwell time ends (policy changes have been seen to take minutes).
Once admitted, the fence key reads and lists; an unsigned request and the bucket-project
key must both be refused the object the fence key wrote. Any admitted extra reader fails
the probe. The policy is removed before exit.

`ipv6`. A normal-path `HEAD` of the bucket is the control. Then the endpoint's IPv6
addresses are looked up and a signed `HEAD` is sent over IPv6 only. No IPv6 address at
the endpoint fails. A host with no IPv6 route, or any connection failure, is
inconclusive: the host and the backend are not told apart.

`limit-counting`. Not measured. Telling a per-address request limit from a per-/64 one
needs two source addresses in one /64 and a request rate at the limit against two
buckets, which this program does not do. It always reports `INCONCLUSIVE` with that
reason, so a missing measurement cannot read as a pass.

`write-and-abandon`. Eight writes to one key, each with an answer deadline. Any write
with no answer fails the probe, and the read-back says whether the unanswered write
committed. Then a one-megabyte write is sent whole and the connection is closed without
reading the answer; the object is polled for. Present and intact passes; present and
damaged fails; not visible in the window is inconclusive, because a later commit cannot
be ruled out.

## The comparison

For each probe the two locations' outcomes are compared:

1. If either location is `INCONCLUSIVE`, the comparison is `INCONCLUSIVE`, and a reason
   shared by both is named as such.
2. If both gave the same answer, the comparison is `INCONCLUSIVE`: the probe did not tell
   the locations apart, so it is not evidence about the target beyond the target's own
   line. Each location's own line still stands.
3. If the answers differ, the comparison carries the target's verdict and states what the
   control answered.

The target and control must name different endpoints, buckets and locations; otherwise
the run is refused, because a control that is the target is not a control.

Two limits to read the output with: `limit-counting` is a stub that always reports
`INCONCLUSIVE` and measures nothing, and a run in which both locations behave correctly
still shows `INCONCLUSIVE` comparison lines for most probes, so read each location's own
line.

## Cleanup

Everything written is removed in reverse order, and the policy only if it is still the one
this run wrote. The `cleanup` line says
how many removals worked and names any key left behind. The bucket itself is not touched;
deleting it is a console step.

## Tests

`test_probe_gateway_storage.py` runs each probe against an in-process fake S3 server
whose behaviour is set per location. The fake behaves differently per location in the
discriminating case, and identically in the case that must come out inconclusive. The
fake sees only key ids; a test asserts the secrets never cross the wire or reach any
output. The same file also checks the run command on this page against the program's own
parser: every option the page names must exist, every probe the page tells the owner to
read must be one the program has, and every required option must appear in the run
command.
