# Delivery notice proof

This proof answers one question with real software: when the mail collector
sends a message through a mail server and asks for a delivery status notice
(DSN), what comes back, and does the collector's own reader understand it?

## What it runs

- The collector's real `createDeliveryClient` (from `src/deliveryClient.ts`)
  sends, with the same DSN request and signed Message-ID that production uses.
- The collector's real `parseDsn` and `toOutcome` (from `src/dsn.ts`) read the
  notices back. Nothing is copied.
- Stalwart `v0.16.17`, pinned by digest, is the mail server. Its objects and
  calls follow the platform's provisioning scripts: bootstrap over the
  management API on port 8080, a sending domain, the collector's account and
  app password, and the same submission policy.
- Three stand-in receivers, written on `node:net`, play the next hop.
- A minimal IMAP reader over TLS on port 993 reads the return-path mailboxes.
- The collector's real `parseOutcomeReturnPaths` and `verifyOutcomeMessageId`
  (from `src/outcomeReturnPaths.ts` and `src/outcomeId.ts`) pick each
  message's envelope sender and check each report's Message-ID.

## Cases

Each case prints one `notice:` line before any assertion is made.

- `a`: the receiver accepts and does not offer DSN in its EHLO answer.
- `b`: the receiver accepts and offers DSN. The stand-in records the MAIL and
  RCPT lines it was sent, so the NOTIFY and ORCPT parameters are visible. The
  stand-in sends no notice of its own.
- `c`: the receiver refuses every recipient with `550 5.1.1`.
- `d`: the control. The same submission as `a`, with no notice requested. The
  run waits the full window and counts any message that arrives.
- `e`: a site's address. The message is from `noreply@herald.sites.proof.test`,
  a host below the sites domain `sites.proof.test`, which is a domain of its
  own on the server with its own DKIM key and its own `outcomes` mailbox. The
  message goes to the same stand-in as `a`. Its report must come back to the
  sites mailbox, not the sending domain's.

Each notice line gives the action, status, Reporting-MTA, From, the time from
send to notice, and what `toOutcome` returned.

Case `e` proves that a site's message leaves the mail server with one
signature, made by the shared sites domain, and that its envelope sender is
`outcomes@sites.proof.test`. The signature is counted on the message as the
stand-in received it, not on the report. A pure function,
`dkimSignatures.ts`, does the count; a unit test checks that it answers two
when the header is repeated and none when it is removed.

## What it asserts

The isolation, the control and the three reports:

- The Stalwart submission port and the stand-in answer from the runner.
- The runner's route table (`/proc/net/route`) has no default route.
- The control send is accepted, and no message arrives in the control window.
- Case `a` gives a report whose action is `delivered` or `relayed`. The action
  is also read from the report's own text, as a cross-check.
- In case `b` the NOTIFY parameter the stand-in was sent includes `SUCCESS`.
- Case `c` gives a report whose action is `failed`.
- The collector's own reader, `parseDsn`, reads the reports of `a`, `b`, `c`
  and `e`. Each report's Message-ID verifies for the recipient the message
  was sent to. `toOutcome` reads `a`, `b` and `e` as `delivered`, and `c` as a
  permanent failure.
- Case `e`: the envelope sender is `outcomes@sites.proof.test`; the message the
  stand-in received has exactly one `DKIM-Signature` header, whose `d=` is
  `sites.proof.test`; and its report is read as delivered.

The "no default route" answer is checked against a positive control. Before the
internal network exists, the same pinned image runs on Docker's default bridge
and must report a default route. Without a route out, a dead network and a
working one would look the same, so the control shows the other answer is
reachable. Both sides use one function, in `network.ts`.

## The setting success reports depend on

Stalwart offers the DSN extension only to a session that has logged in, unless
it is told otherwise. The collector's SMTP library reads what a server offers
from its greeting, before it logs in, and leaves the NOTIFY request out when DSN
was not offered. No error is raised: failure reports still come, because a
server sends those unasked, and success reports never do. So the proof sets
`x:MtaExtensions` to offer DSN on the submission port (`DSN_ON_SUBMISSION` in
`stalwart.ts`). A mail server the collector sends through needs the same setting.

## What it does not prove

- A temporary refusal (`451`) is not tested.
- The stand-in never sends a notice of its own, so case `b` shows what
  Stalwart does when the next hop accepts and says nothing. It does not show
  what a real receiver sends.
- Production mail is not involved. The made-up domains are `send.proof.test`,
  `sites.proof.test`, `herald.sites.proof.test`, `plain.receiver.test`,
  `dsn.receiver.test`, `refuse.receiver.test` and `mx1.proof.test`.
- Only the Stalwart version pinned in `run.ts` is covered.

## How the proof reaches the stand-ins

There is no DNS server in the proof. Stalwart's outbound route expression sends
each recipient domain to a named relay route. Each relay route points at the
runner's fixed address on its own port (2525, 2526, 2527), with plain SMTP and
no STARTTLS. Stalwart's own domains are delivered locally.

## Isolation

The proof runs on a Docker network made with `--internal`. Stalwart and the
runner are the only containers on it, at fixed addresses. The images are pulled
before the network is created. The runner reaches Stalwart by a host entry
pointing at Stalwart's fixed address.

The host checks three things before Stalwart starts, and stops if any fails:
the positive control above reports a default route on the default bridge; the
network's `Internal` flag, as Docker reports it, is `true`; and Stalwart is
attached to that network and no other. Inside the runner, the route table check
is the isolation assertion. A connection to an outside address is not tried,
because whether such an address answers is not something the proof controls.

## Certificates

Stalwart presents a certificate the proof did not issue, and makes a new one at
each start. After the last restart the host runner reads it with
`openssl s_client`, and the proof pins its exact bytes. Every later
connection, to submission and to IMAP, accepts only that certificate. No file
under `src/` changes how certificates are checked.

## Running it

From `services/mail-collector`, after `pnpm install`:

```
pnpm exec tsc -p docker-proof/delivery-notice/tsconfig.json
node dist/delivery-notice/docker-proof/delivery-notice/run.js
```

It needs Docker. The CI workflow is `.github/workflows/mail-delivery-notice-proof.yml`.
On failure, `run.ts` prints Stalwart's logs with any line that might hold a
credential removed.

## Files

- `run.ts`: host side. Images, network, Stalwart, the three phases, cleanup.
- `proof.ts`: runner side. `bootstrap`, `provision` and `run` phases.
- `stalwart.ts`: management API calls and the policy shapes.
- `standin.ts`: stand-in receivers.
- `dkimSignatures.ts`: counts the `DKIM-Signature` headers of a message.
- `imap.ts`: minimal IMAP reader.
- `pin.ts`: certificate pinning.
- `network.ts`: the default-route check, shared by the proof and the control.
- `default-route.ts`: the positive control, run on the default bridge.
- `constants.ts`: names, addresses, pinned images.
