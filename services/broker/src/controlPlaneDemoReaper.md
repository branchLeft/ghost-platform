# controlPlaneDemoReaper.ts

The control-plane demo reaper (LLD-12 section 03, the lease's end; design in
ghost-platform-docs 19-try-it-now-design/12a). One sweep finds every demo
whose term has passed while it still holds a slot, and for each one, in
order. Before that, one step ends the demos whose prospect asked to end them
(the front door's "end my demo now"): the store moves each one's term to now,
refusing unless the prospect's request is on record, so the demo is an expired
term for this same sweep and takes the path below like any other. A demo that
cannot be ended is logged and left for the next sweep.

1. moves the demo to EXPIRING, but only if, in the store's own transaction,
   it still holds a slot and its term has still passed (a demo extended or
   promoted since the list was read is skipped);
2. sends the broker's ordinary signed `/reset` for the demo's slot;
3. only when the reset answers `free`, retires the demo's hostname in the
   register and records PURGED.

A reset answered `held-evidence` (the slot holds evidence, which is never
reset) is the quiet outcome `held-evidence`: not retried in the sweep, not
counted as a failure, and the hostname and demo are left as they are.

Any other reset answer (`refused`, `locked`, `unanswered`) leaves the
hostname unretired and the demo unrecorded: the next sweep asks again. The
reaper holds no key of its own; it is handed the control plane's `DemoBroker`
(the same signed tunnel the lifecycle worker uses), so it cannot reach the
broker any other way. The database is reached only through `ReaperStore`,
which the portal data layer's `ProvisionerDb` satisfies structurally, so this
package does not depend on the portal.

A sweep that completes (its query answered) calls `ping` once, the dead-man
signal. A sweep that throws before that does not ping, so the dead-man
silence is what reports a stopped reaper. The ping is never on a timer of
its own (the drain workers' rule, deadmans-switch/src/heartbeat.ts).
