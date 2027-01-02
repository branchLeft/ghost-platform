# controlPlaneDemoLifecycle.ts

## runLifecyclePass

The lifecycle worker's one pass, run by a timer on ops1 from the control plane's
applications image (the entry point is `portal/apps/src/lifecycle/main.ts`). It
decides nothing the portal data layer or the provisioning step does not already
decide; it picks the order and the slot. In order:

1. `store.exclusive`: the pass runs only while no other pass holds the advisory
   guard. A pass that finds it held returns `{ skipped: true }` at once: nothing
   is swept or provisioned, and no heartbeat is written (the pass that holds the
   guard writes its own).
2. `store.sweepStaleProvisioning(seconds)` (default 1800, `staleProvisioningSeconds`
   to change it): a demo left in PROVISIONING by a killed process is moved to FAILED
   before anything new is claimed. Its hostname stays unretired, so its slot stays
   held until its slot reads free.
   Then each FAILED demo still holding its hostname (`store.failedHoldings()`) is
   released, by retiring the hostname, only when the broker answers that its slot
   is free; with no recorded slot, only when every slot no demo holds is free.
   This step never resets a slot: nothing recorded says whether the passphrase
   was mailed. Any other answer is logged and the place stays held for a person.
3. `store.promoteWaiting(places)` gives free places to the longest-waiting requests.
4. `store.unadmittedRequests()`, oldest submission first: each open request with no
   state is begun (`beginDemo`), and each at VERIFIED is admitted (`admit`), to
   CLAIMED or WAITING. No person's click is involved. A held-back test address is
   offered again on a later pass, writing nothing. A throw is logged by class name,
   counted as `errored`, and the next request goes on.
5. `store.claimedDemoIds()`, oldest claim first. For each demo, in that order:
   `store.boundSlots()` is read again (a demo just provisioned has bound its
   slot), the lowest candidate slot (`slots`) that no binding holds is chosen, and
   `provisionDemo` runs on it. No free slot stops the loop (`lifecycle: no free
   slot`); the remaining demos stay CLAIMED for the next pass.
6. One demo never stops the next. `DemoNotClaimedError` and
   `DemoRecordMissingError` (the demo moved on, or has no request or term) are
   logged by their reason code and counted as `left`; any other throw is logged by
   its class name only, never its message (which may hold an address or a
   passphrase), and counted as `errored`.
7. The heartbeat is written once, after the loop, and only when the pass reached
   its end. A throw from the guard, the sweep, `claimedDemoIds` or `boundSlots`
   fails the pass: `runLifecyclePass` rejects, the caller exits non-zero, and no
   heartbeat is written, so a monitor sees a worker that is not finishing. A
   heartbeat that cannot be written also fails the pass.

`LifecycleWorkerStore` is `LifecycleStore` plus the methods above; the portal
data layer's `ProvisionerDb` has them with these shapes and is passed in as it is
(this package does not depend on the portal). `provision` is the provisioning
step's `ProvisionDeps` as given: it carries `sendArrival`, which this module never
builds.

A slot's binding is written when the reconcile answers `running` and is deleted
only when the demo is PURGED, so `boundSlots` does not list every binding: it
lists the slots a demo still holds. That is the binding of a demo in a
slot-holding state, or of a FAILED demo whose hostname is not yet retired. The
binding of a PURGED demo, or of a FAILED demo whose hostname is retired (the
worker retires it once the slot is freed), is free, so a freed slot is offered
again.

Logs carry reason codes and counts only: never an address, a hostname, a
passphrase, a demo id or an error message.

## writeHeartbeat

`writeHeartbeat(stateDir, { atSeconds, demosHandled })` writes
`branchleft_demo_lifecycle.prom` in the Prometheus textfile format, for node_exporter:

- `branchleft_demo_lifecycle_last_pass_timestamp_seconds <unix>`
- `branchleft_demo_lifecycle_demos_handled <n>` (demos taken to LIVE or FAILED this pass)
- `branchleft_demo_lifecycle_free_slots <n>` (candidate slots no demo holds when the pass ended; 0 means every candidate slot is held; a CLAIMED demo waits only when the pass also sets `noFreeSlot`)
- `branchleft_demo_lifecycle_unhealthy_slots <n>` (candidate slots the broker shows as broken when the pass ended, held or not: no usable `status` answer, a throw, phase `error`, or phase `running` with `healthy: false`; a free slot is never counted; a dead slot no demo holds counts here and also in `free_slots`)

It is atomic: a temp file named so that it does not end in `.prom`, made mode 0644
before it holds anything (whatever the process umask), then renamed over the
textfile. A reader sees the old file or the new one, never a half-written one.

## Not here

The worker's entry point and its environment, the mailer for the owner's copy, the
units and timer that run it, and the alert rule on the heartbeat's staleness.
