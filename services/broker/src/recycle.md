# The recycle (`handleReset`)

## What a recycle is

`POST /reset` is the recycle of a demo slot (LLD-2): the lease and the gate hash
are revoked, both colours stopped, the slot wiped, and the slot is `free` for the
next lease. `free` means every residue on demo1 is gone, and the broker has one
step for all of them: the wrapper's `reset`.

| Residue                                                      | Removed by                                                                                                                                                | Proven by                                                                                       |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| the gate cookie                                              | the lease record and gate entry removed first (`clearLeaseAndHash`); the next lease gets a new id and a rotated hash                                      | `recycle.test.ts`; the real-Caddy gate proof (`scripts/test-demo-gate.sh`)                      |
| the slot directory, both colours, the volumes, the env files | the wrapper's `reset` verb                                                                                                                                | `demo-host/provision/test_recycle_residue.py`, `sabotage_recycle_residue.py`                    |
| the occupant's unsent mail and its mail credential           | the same `reset` verb: the host minted the occupancy key at the slot's first `start`, and `reset` purges that occupancy's spool batches and credential    | `demo-host/provision/test_branchleft_slot.py`, `sabotage_branchleft_slot.py`; `recycle.test.ts` |
| the hostname's place in the register                         | **not the broker.** The register is on ops1. The caller there (the reaper on ops1) retires it after `/reset` returns `free`, and before it records PURGED | `portal/data/test/hostnameRegister.test.ts`                                                     |

The broker never names a lease to the host, and the wrapper has no purge verb
of its own. The occupancy key is the host's: see `branchleft_slot.md`, "The
occupancy record".

The gate entry for the hostname is removed by the broker with the lease, so the
old name stops answering at the gate as soon as `/reset` starts.

## Order

In `handleReset`, inside the slot lock:

1. Write the slot's state as `resetting`.
2. Remove the lease record and the gate entry. The previous visitor's cookie is
   dead from here, whatever happens next.
3. Forget the slot's Ghost key; run the wrapper's `reset`, which stops both
   colours, purges the occupancy's mail and credential, and wipes the slot.
4. Write `free`.

The mail purge is inside the wrapper's `reset`, after both colours are stopped:
until Ghost is stopped it could queue more mail under the old occupancy.

After `free` is returned, the caller on ops1 retires the hostname in the
register. The broker never holds a credential for ops1 and never reaches its
database.

## A frozen slot is never reset

`POST /freeze` removes the lease record and detaches the slot's evidence. A
slot holding frozen or detached evidence is never reset: a `/reset` after the
freeze is refused (`held-evidence`) before the wrapper `reset` runs, so the slot
is never recycled and the occupancy is never purged. `recycle.test.ts` covers
freeze, then reset.

## A failure never ends `free`

A failing wrapper `reset` writes `error` and answers 503, with access already
revoked. The retry runs the wrapper's `reset` again: the purge and the wipe are
idempotent, and the occupancy record survives until the purge has finished. A
slot in `error` is not re-leased: `/reconcile` does not take it while its reset
keeps failing (`recycle.test.ts`, the sabotage case). A lease record that cannot
be read does not hold the reset, because nothing the reset removes is named by
the lease.
