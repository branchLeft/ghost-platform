# probe-gateway-storage.py

The storage gateway re-signs what it forwards to the object storage backend. Some questions
about how the backend treats those requests were never measured. This program asks them of
two buckets it makes itself, in two locations: the target and the control. It deletes the
buckets it made when it ends, whatever happens.

- Provider: Hetzner Object Storage.
- Target location: `nbg1`, the location under test (the one the media buckets are set to use).
- Control location: `fsn1`, the second location, the comparison.

## Run it once

You need: a checkout of this repository on `main`, `/usr/bin/python3`, and the values listed
under "The values you type". The program makes both buckets, so you create none.

1. Update the checkout, then go into the scripts directory:

   ```sh
   printf 'Checkout path (the ghost-platform folder): '; read -r GW_CHECKOUT
   cd "$GW_CHECKOUT" && git checkout main && git pull
   cd infra/provisioning/scripts
   ```

2. Type each value at its prompt. Key secrets are read without echo.

   ```sh
   printf 'Target endpoint: '; read -r GW_TARGET_ENDPOINT; export GW_TARGET_ENDPOINT
   printf 'Target location: '; read -r GW_TARGET_LOCATION; export GW_TARGET_LOCATION
   printf 'Control endpoint: '; read -r GW_CONTROL_ENDPOINT; export GW_CONTROL_ENDPOINT
   printf 'Control location: '; read -r GW_CONTROL_LOCATION; export GW_CONTROL_LOCATION
   printf 'Owner key id: '; read -r GW_OWNER_KEY_ID; export GW_OWNER_KEY_ID
   printf 'Owner secret: '; read -rs GW_OWNER_SECRET; echo; export GW_OWNER_SECRET
   printf 'Fence key id: '; read -r GW_FENCE_KEY_ID; export GW_FENCE_KEY_ID
   printf 'Fence secret: '; read -rs GW_FENCE_SECRET; echo; export GW_FENCE_SECRET
   ```

3. Run the program from the scripts directory:

   ```sh
   /usr/bin/python3 -I probe-gateway-storage.py \
     --target-endpoint-env GW_TARGET_ENDPOINT \
     --target-location-env GW_TARGET_LOCATION \
     --control-endpoint-env GW_CONTROL_ENDPOINT \
     --control-location-env GW_CONTROL_LOCATION \
     --owner-key-id-env GW_OWNER_KEY_ID \
     --owner-secret-env GW_OWNER_SECRET \
     --fence-key-id-env GW_FENCE_KEY_ID \
     --fence-secret-env GW_FENCE_SECRET
   ```

   One run executes all six probes at both locations; there is no option that runs only some.
   It takes several minutes, because `allow-fence` waits for the policy to take effect. At the
   default dwell of 300 seconds it can take about ten minutes: up to 300 seconds for the first
   write, then up to 300 seconds more for the reads, lists and delete. Both locations run at
   once, so the wait is not doubled again.

4. Read the last line, then paste back what it printed (see "What to paste back"). Then
   revoke both keys (see "The two keys").

Ctrl-C is safe to press: the run finishes or stops what it is doing, checks each bucket it
may have made, and prints the buckets to check. If you interrupt it, read "After an
interrupt" before you do anything else.

## The values you type

Every value is typed at a prompt. The program is given the NAMES of the variables that hold
them, never the values, so no value appears on the command line or in a file.

| Prompt | Where you find it | Which project |
|---|---|---|
| Target endpoint | The Hetzner Object Storage host (a host name, no `https://`) for location `nbg1`. | Not a secret. |
| Target location | `nbg1`. | Not a secret. |
| Control endpoint | The Hetzner Object Storage host for location `fsn1`. | Not a secret. |
| Control location | `fsn1`. | Not a secret. |
| Owner key id, Owner secret | An S3 access key created in the control panel for the owner project (below). The key shows its id and secret when it is created. | The owner project. |
| Fence key id, Fence secret | An S3 access key created in the control panel for the fence project (below). | The fence project. |

## The two keys

- The owner key belongs to an empty project, made only for this run. It holds no bucket and
  nothing else. It is never the production project, and never a project that holds live
  storage. The owner key needs to create, list, read, write and delete buckets and objects,
  and to read and write a bucket policy, and nothing more.
- The fence key comes from another project, a separate key-only project that also holds
  nothing. Why it is separate: the `allow-fence` probe applies a bucket policy that admits only
  the fence key, then shows that the owner's own key is refused. If the fence key came from
  the owner's project, that refusal would prove nothing. The program refuses a run in which
  the two keys are the same key.
- Revoke both keys after the run, whatever it printed. Revoke them in the control panel, and
  delete the two projects if they hold nothing else.

## What the program does

It makes two buckets with the owner key, one per location. Each name begins
`branchleft-gw-probe-`, then the run's id, then `-target` or `-control`. Before it creates a
bucket it checks the name is free. It then runs the six probes, removes what they wrote, and
finally settles each bucket it may have made:

- A bucket whose create it saw succeed, after a check that the name was free, is emptied and
  deleted. Only objects under the run's own prefix are removed. If anything else is in the
  bucket, or a bucket policy that the run did not write, nothing is deleted and the bucket is
  named.
- A bucket whose create was not answered (a timeout, a dropped connection, a 5xx), or that an
  interrupt caught during the create, is never emptied or deleted. The program looks at it. If
  it is there, or the look could not say it is not, the bucket is named to check.

## What to paste back

Paste back the output from the line that starts `run ` down to the last line (the line that
starts `all proven`, `something failed` or `run it again`). If there is no `run ` line, the
run was refused before it started: paste the `refused:` line and the last line. Do not paste
the prompts, the values, or the `started` lines.

## Exit codes and the last line

The last line is always one of three phrases, and the exit code matches it.

| Exit | Last line starts | When | What to do |
|---|---|---|---|
| 0 | `all proven` | The five measured probes are PASS at both locations, and every bucket was deleted. | Paste back the output. |
| 1 | `something failed` | A probe is FAIL at a location; the supplier refused to create a bucket (`refused create`); the supplier refused to delete a bucket; or a bucket holds anything this run did not put there (`not deleted`, the name is on the last line). | Paste back the output. Check the named bucket in the control panel and delete it there if it is still present. |
| 2 | `run it again` | A value was refused, so nothing was started. | Fix the value named on the `refused:` line, then run again. |
| 3 | `run it again` | A bucket name was already in use, or was not proven free, or a new bucket was not clean. The program did not use it. | Run again. The name is new each run. |
| 4 | `run it again` | A probe got no usable answer (a timeout, a dropped connection, a 5xx); the run was interrupted; a create was not answered; or a bucket was not confirmed deleted (named on the last line). | Check each named bucket in the control panel, delete any that is there, then run again. |

`limit-counting` is not measured by this program and is never PASS. It is left out of the
`all proven` line on purpose, and the line says so.

Every probe line reads `PASS`, `FAIL` or `INCONCLUSIVE`, then the reason, then the answers it
rests on in square brackets. `FAIL` means the backend answered
and the answer is the wrong one. `INCONCLUSIVE` means there was no usable answer. A
comparison line is `INCONCLUSIVE` whenever both locations answered alike, which is expected
when both behave correctly; read each location's own line.

## Where the IPv6 answer comes from

The `ipv6` lines say `from this machine`. The probe tests the machine it runs on: its own
route to the endpoint's IPv6 addresses. A run from your laptop does not answer whether the
gateway host has IPv6 egress. That question needs a run from the gateway host.

## After an interrupt

Do this before anything else, whatever the run printed:

1. Read the last line. If it names buckets, each one is still to check.
2. In the control panel, list the buckets of the owner project. Find every bucket whose name
   starts `branchleft-gw-probe-`. For each one the run named, delete it if it is there (it
   holds only probe objects, and the run wrote nothing else). A bucket you cannot tell apart
   from another, do not delete: paste back its name instead.
3. Revoke both keys and delete the two projects if they hold nothing else.
4. Run again only after step 2 shows no `branchleft-gw-probe-` bucket is left.

## Which buckets it will touch

Only the two it creates in this run, identified by the run's own names. It never uses, empties
or deletes a bucket that existed before the run, or one it did not see created.

The program runs under the system `/usr/bin/python3` (3.9 on the owner's Mac), so it uses
nothing newer than 3.9; a test checks this.

## Inputs and what is never shown

Every option takes the NAME of an environment variable. No value goes on a command line,
into a file, or into output:

- an argument that is not a plausible variable name is refused without being echoed;
- a refusal names the option, never the value;
- every line is passed through a redactor that replaces each endpoint, bucket, key id and
  secret with a marker, and a probe that raises is reported by exception type and a
  redacted message;
- the credential objects hide their fields from `repr`.

The prompts echo the endpoints and key ids you type; paste back only the program's output,
never the prompts.

## The probes

`head-missing`. The owner key writes an object and lists the bucket, then a `HEAD` of a
present object must be 200 before a `HEAD` of a missing object is read. 404 passes; 403 fails.

`upload-no-crc32`. A single upload with Ghost's CRC32 checksum header is the control. A
single upload without it, then a three-step multipart upload without it (create, two parts,
complete), are the probe. The object is read back and compared by digest. A refusal of the
probed upload is FAIL; a timeout, a dropped connection or a 5xx is INCONCLUSIVE.

`allow-fence`. The fence key must be refused before any policy exists. The owner key then
applies a policy with two Allow statements, both naming the fence key's principal only: one
for the bucket's list actions (`ListBucket` and `ListBucketVersions`), one for the object
actions (`GetObject`, `PutObject`, `DeleteObject`). The program polls the fence key's write
until it is admitted or the dwell time ends.

Once the write is admitted, the program runs rounds. Each round asks every action not yet
admitted, once and in turn: the read of the first object, the list, the list of versions, the
write of a second object, and the delete of that second object.
An action already admitted is not asked again. A round is followed by a wait of 15 seconds.
The rounds stop when every action is admitted or the shared wait ends. That wait is the dwell
time, counted from the admitted first write. So one action that is never admitted does not use
up another's wait. The delete is asked only once the second object is written; if it never is,
the line says `DELETE=not asked`, which says nothing about the delete.

After the rounds, an unsigned request and the owner's project key must both be refused the
first object. The fence key never deletes the first object, so these checks do not depend on
the delete.

Each location's line ends, in square brackets, with every action's answers in order and when
it was admitted, for example `LIST=403 AccessDenied x4, 200 after 60s`, or `LIST=403
AccessDenied x21, never in 300s`. No key, name or body is shown.

- An action never admitted, and refused on every ask, is `FAIL`, and the line names it and the
  wait.
- An action admitted after its first ask passes, and the line says how late.
- An action never admitted that was not refused on every ask (a timeout, a dropped
  connection or a server error among its answers) is `INCONCLUSIVE`.

The policy is removed before exit. Anything the fence key wrote is removed by the bucket's own
key after that, so a refused delete leaves nothing behind.

`ipv6`. A normal-path `HEAD` of the bucket is the control. Then the endpoint's IPv6
addresses are looked up and a signed `HEAD` is sent over IPv6 only. No IPv6 address at the
endpoint fails. A host with no IPv6 route, a failed lookup or any connection failure is
inconclusive: the host and the backend are not told apart.

`limit-counting`. Not measured. It always reports `INCONCLUSIVE` with that reason, so a
missing measurement cannot read as a pass.

`write-and-abandon`. Eight writes to one key, each with an answer deadline. A write with no
answer is inconclusive, and the read-back says whether it committed. Then a one-megabyte
write is sent whole and the connection is closed without reading the answer; the object is
polled for. Present and intact passes; present and damaged fails; not visible in the window
is inconclusive.

## The comparison

For each probe the two locations' outcomes are compared. If either is `INCONCLUSIVE`, the
comparison is `INCONCLUSIVE`. If both gave the same answer, the comparison is
`INCONCLUSIVE`: the probe did not tell the locations apart, so each location's own line
stands alone. If the answers differ, the comparison carries the target's verdict and says
what the control answered. For `allow-fence` the comparison looks at the last answers only, so
two locations that differ only in how long an action took count as the same answer.

The target and control must name different endpoints and locations; otherwise the run is
refused, because a control that is the target is not a control.

## Cleanup

Everything written is removed in reverse order, and the policy only if it is still the one
this run wrote. The `cleanup` line says how many removals worked. Then each bucket the run
may have made is settled, as described under "What the program does", with one `bucket` line
for each.

## Tests

`test_probe_gateway_storage.py` runs each probe, and the whole run, against an in-process
fake S3 server whose behaviour is set per location. The fake knows the keys only by id, so
these tests prove what the probe asks and how it reads the answers, never what the real
backend does.
