# controlPlaneDemoKey.ts

A demo's description carries the public half of the break-glass key from the day
it is made. A demo made while the switch was off has none, so the button on its
owner's trial page opens nothing. This step closes that gap by itself: nobody
asks for the trial again and nobody touches the host.

Each pass, after provisioning, sends every `LIVE` or `EXTENDED` demo a reconcile
marked `keepPassphrase` (`app.md#giveslotitskey`). The broker moves the demo to
its second copy with the key in place. The demo's data, address and passphrase
do not change.

- **Repeats are free.** The broker answers 200 without a deploy once the copy
  serving the slot was deployed with the key.
- **The first copy is stopped.** After a move both copies run against one
  database, the first one drained. `/stop` ends it, and the broker refuses that
  until the new copy has served a real request. So the step asks on every pass.
- **A failure leaves the demo running** on its first copy, with its passphrase
  and data. The line in the log names the slot and a reason code. The next pass
  asks again, and the broker tries again an hour after the failure.
- **No hash is sent.** A broker too old to know `keepPassphrase` drops the field
  without a word and would deploy any hash it was given. The passphrase field is
  therefore empty, which every broker version refuses, so a worker ahead of its
  broker changes nothing.
