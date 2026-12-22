# probe-gateway-storage.py

The storage gateway re-signs what it forwards to the object storage backend. Some questions
about how the backend treats those requests were never measured. This program asks them of
two buckets it makes itself, one in the location under test (the target) and one in a second
location (the control). It deletes both buckets when it ends, whatever happens.

## Run it once

You need: a checkout of this repository on `main`, `/usr/bin/python3`, and the values listed
under "The values you type". Nothing else: the program makes both buckets, so you make none.

1. Update the checkout:

   ```sh
   cd /path/to/ghost-platform
   git checkout main && git pull
   ```

2. Run the command below. It asks for each value in turn. Key secrets are read without echo.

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

   ```sh
   cd infra/provisioning/scripts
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

   Run it from the `cd infra/provisioning/scripts` line. One run executes all six probes at
   both locations; there is no option that runs only some. It takes several minutes, because
   `allow-fence` waits for the policy to take effect (300 seconds by default).

3. Check the last line, then paste back what it printed (see "What to paste back").

Stopping it with Ctrl-C is safe: it finishes what it is doing, deletes both buckets, and
prints `run it again`. Wait for it to finish before you close the terminal.

## The values you type

Every value is typed at a prompt. The program is given the NAMES of the variables that hold
them, never the values, so no value appears on the command line or in a file.

| Prompt | Where you find it | Which project |
|---|---|---|
| Target endpoint | The object storage host (a host name, no `https://`) that the provider shows for the target location. | Any; it is not a secret. |
| Target location | The short location code the provider uses for the target location, in lower case. | Any; not a secret. |
| Control endpoint | As the target endpoint, for a different location. | Any. |
| Control location | As the target location, for the control's location. It must differ from the target's. | Any. |
| Owner key id, Owner secret | An S3 access key created in the provider's console, in the project that holds the storage (the bucket's own project). The key shows its id and secret when it is created. | The bucket's own project. It needs to create, list, read, write and delete buckets and objects, and to read and write a bucket policy. |
| Fence key id, Fence secret | An S3 access key created in a second project that holds no buckets and nothing else. | A separate, key-only project. |

Why the fence key is in a separate project: the `allow-fence` probe applies a bucket policy
that admits only the fence key, then shows that the owner's own project key is refused. If
the fence key came from the owner's project, that refusal would prove nothing. The program
refuses a run in which the two keys are the same key.

## What the program does

It makes two buckets with the owner key, one per location. Each name begins
`branchleft-gw-probe-`, then the run's id, then `-target` or `-control`. Before it makes a
bucket it checks that no bucket of that name exists; if one does, it refuses and touches
nothing. It then runs the six probes and removes what they wrote, and last of all deletes
each bucket it made, emptying it first. It never uses or deletes a bucket that existed before
the run.

## What to paste back

Paste back the output from the line that starts `run ` down to the last line (the
line that starts `all proven`, `something failed` or `run it again`). If there is no `run `
line, the run was refused before it started: paste the `refused:` line and the last line.
Do not paste the prompts, the values, or the `started` lines.

## Exit codes and the last line

The last line is always one of three phrases. The exit code matches it.

| Exit | Last line starts | Meaning | What to do |
|---|---|---|---|
| 0 | `all proven` | The five measured probes are PASS at both locations. | Paste back the output. |
| 1 | `something failed` | A probe is FAIL at a location, or a bucket was not deleted (its name is on the last line). | Paste back the output. For a bucket not deleted, delete that bucket in the provider's console, then paste back. |
| 2 | `run it again` | A value was refused. Nothing was created. | Fix the value named on the `refused:` line and run again. |
| 3 | `run it again` | A bucket name was already in use, or a new bucket was not clean, or the name could not be checked. Nothing was written there. | Run again; the name is new each run. |
| 4 | `run it again` | A probe got no usable answer (a timeout, a dropped connection, a 5xx), or the run was interrupted. | Run again. Do not read it as a failure. |

`limit-counting` is not measured by this program and is never PASS. It is left out of the
`all proven` line on purpose, and the line says so.

Every probe line reads `PASS`, `FAIL` or `INCONCLUSIVE`. `FAIL` means the backend answered
and the answer is the wrong one. `INCONCLUSIVE` means there was no usable answer. A
comparison line is `INCONCLUSIVE` whenever both locations answered alike, which is expected
when both behave correctly; read each location's own line.

## Where the IPv6 answer comes from

The `ipv6` lines say `from this machine`. The probe tests the machine it runs on: its own
route to the endpoint's IPv6 addresses. A run from your laptop therefore does not answer
whether the gateway host has IPv6 egress. The laptop run does not answer that question;
it needs a run from the gateway host.

## If a bucket is left behind

The last line names it, and a `bucket ...: NOT deleted` line says why. Delete that bucket in
the provider's console (its name starts `branchleft-gw-probe-`), then paste back the output.
The program never deletes a bucket it did not make.

## Which buckets it will touch

Only the two it made in this run, identified by the run's own name. Before it makes them it
reads the bucket and checks there is nothing in it. If a bucket of that name already exists,
the program refuses with exit 3 and leaves it alone.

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

The prompts for the endpoints and key ids echo what you type; paste back only the program's
output, never the prompts.

## The probes

`head-missing`. The owner key writes an object and lists the bucket, then a `HEAD` of a
present object must be 200 before a `HEAD` of a missing object is read. 404 passes; 403 fails.

`upload-no-crc32`. A single upload with Ghost's CRC32 checksum header is the control. A
single upload without it, then a three-step multipart upload without it (create, two parts,
complete), are the probe. The object is read back and compared by digest. A refusal of the
probed upload is FAIL; a timeout, a dropped connection or a 5xx is INCONCLUSIVE.

`allow-fence`. The fence key must be refused before any policy exists. The owner key then
applies a policy with one Allow naming the fence key's principal only, and the program polls
the fence key's write until it is admitted or the dwell time ends. Once admitted, the fence
key reads and lists; an unsigned request and the owner's project key must both be refused
the object the fence key wrote. The policy is removed before exit.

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
what the control answered.

The target and control must name different endpoints and locations; otherwise the run is
refused, because a control that is the target is not a control.

## Cleanup

Everything written is removed in reverse order, and the policy only if it is still the one
this run wrote. The `cleanup` line says how many removals worked. Then each bucket this run
made is emptied and deleted, and a `bucket` line says so for each.

## Tests

`test_probe_gateway_storage.py` runs each probe, and the whole run, against an in-process
fake S3 server whose behaviour is set per location. The fake knows the keys only by id, so
these tests prove what the probe asks and how it reads the answers, never what the real
backend does.
