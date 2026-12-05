# recycle.ts

## What a recycle is

`POST /reset` is the recycle of a demo slot (LLD-2): the lease and the gate hash
are revoked, both colours stopped, the slot wiped, and the slot is `free` for the
next lease. The recycle adds the residues the wrapper cannot reach, and makes
`free` mean that every one of them is gone on demo1:

| Residue                         | Removed by                                                                                                              | Proven by                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| the gate cookie                 | the lease record and gate entry removed first (`clearLeaseAndHash`); the next lease gets a new id and a rotated hash    | `recycle.test.ts`; the real-Caddy gate proof (`scripts/test-demo-gate.sh`)      |
| the slot directory, both colours, the volumes, the env files | the wrapper's `reset` verb                                                                         | `demo-host/provision/test_recycle_residue.py`, `sabotage_recycle_residue.py`    |
| the lease's unsent mail         | `RecycleEffects.purgeUnsentMail`, which is the wrapper's `purge-lease <lease-id>` verb (`mailgun-shim`'s `purgeLease`) | `services/mailgun-shim/test/unit/storeLeasePurge.test.ts`, `recycle.test.ts`    |
| the hostname's place in the register | **not the broker.** The register is on ops1. The caller there (the reaper on ops1) retires it after `/reset` returns `free`, and before it records PURGED | `portal/data/test/hostnameRegister.test.ts` |

The gate entry for the hostname is removed by the broker with the lease, so the
old name stops answering at the gate as soon as `/reset` starts.

## Order

In `handleReset`, inside the slot lock:

1. Read the lease the slot holds (`readRetiringLease`) and write it into the
   slot's state as `retiring`, with phase `resetting`.
2. Remove the lease record and the gate entry. The previous visitor's cookie is
   dead from here, whatever happens next.
3. Forget the slot's Ghost key; run the wrapper's `reset`.
4. Only then: purge the lease's unsent mail through the wrapper's `purge-lease`.
5. Write `free`, which drops `retiring`.

The purge comes after the wrapper because the wrapper stops both colours: until
Ghost is stopped it could queue more mail under the old lease.

After `free` is returned, the caller on ops1 retires the hostname in the
register. The broker never holds a credential for ops1 and never reaches its
database.

## A frozen slot is recycled the same way

`POST /freeze` also removes the lease record, so it reads `retiring` first,
before access is cut, and writes it into the state (an unreadable record stops
the freeze there, `detaching` and `frozen`, access untouched). `releaseHeldEvidence`
carries it through the confirmed detach. A `/reset` after the detach therefore
purges exactly as one on a running slot does, and ends `error`, never `free`,
while the purge fails. `recycle.test.ts` covers freeze, then reset.

## A failure never ends `free`

A failing wrapper or purge writes `error` and answers 503. `retiring` is carried
in the state through every write until `free` (`writeSlotState`), so a retry, or
a broker that died mid-reset and was recovered at boot, still knows which lease's
mail to purge after the lease record is gone. The purge is idempotent: a retry
repeats it harmlessly. A slot in `error` is not re-leased: `/reconcile` does not
take it while its purge keeps failing (`recycle.test.ts`, the sabotage case).

A lease record that exists but cannot be read is a 503 with nothing removed: the
lease it names is unknown, so its mail could not be purged by lease, and the
broker does not guess. An operator settles it (the record is the file
`<leaseDir>/<slot>.json`).

## Wiring

`server.ts` builds `recycle` as `wrapperRecycleEffects(wrapper)`: the purge is
the wrapper's `purgeLease`, and nothing else. The purge's database path is the
wrapper host's own setting for `mailgun-shim`; the broker does not read it.
Until the host side dispatches `purge-lease` and its sudoers line is in place,
the purge fails and a reset of a leased slot ends `error`, never `free`.
