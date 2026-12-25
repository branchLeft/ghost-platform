# controlPlaneDemoArrival.ts

## createSendArrival

The production `sendArrival` the provisioning step is given (`ProvisionDeps`), for
the process on ops1 that runs it. For one arrival, in order:

1. The address is classified. A reserved test address (a well-formed address on
   `.invalid`, `isReservedTestAddress`) goes to the sink. One plain address that
   is not on `.invalid` is a prospect's and goes to the real mailer. Anything else
   is refused: several addresses, a display name, or a `.invalid` address the sink
   would not hold. A refusal sends nothing, copies nobody and holds nothing, and
   throws `ArrivalRefusedError` (`address`).
2. A prospect's address with no real mailer configured is refused the same way
   (`no-real-mailer`). `sendToProspect` is optional because the broker package has
   no mail dependency and no prospect mail path exists on main: the portal's SMTP
   mailer carries support tickets only. A real prospect's arrival therefore fails
   closed (the attempt ends `mail`) until a real path is passed in.
   A real address is also refused (`not-accepted`) unless `acceptsProspect` is
   given and returns true for it. Missing means nobody. The address is passed
   trimmed and in lower case. Like the other refusals, this happens before the
   owner's copy is sent.
3. The owner's copy of the passphrase is sent (`copyPassphraseToOwner`) for every
   arrival. For a reserved test address the copy goes to the same sink as the
   arrival and never to the owner's mailbox: on a test run the owner gets no mail
   (owner ruling, 7 Dec). The sink then holds the copy first and the arrival
   second. For a prospect the copy goes to the owner's mailbox. If the copy is not
   held or sent, the arrival is not sent.
4. The arrival goes through `divertReservedArrival`: a reserved address is held in
   the sink and never handed to the real mailer; every other address goes to the
   real mailer and never to the sink.

It resolves only once the arrival has gone and throws when it has not, so the
attempt fails rather than reaching LIVE with a passphrase nobody was sent.

Logs carry reason codes only, never an address or a passphrase.

The sink is in memory (`testMailSink.ts`). The process that sends and the process
that serves `answerSinkRead` must be one process, or the sink must first be given
a shared store; a worker that runs as separate timer passes cannot share it.
