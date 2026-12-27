# Promotion host steps: what a promotion rests on

The narrative of `src/promotionHosts.ts`, moved here (CMT-3).

What a promotion rests on, and how a rerun is kept safe:
- The controller's own ledger (one ordered history per promotion) is the memory of what was
  done and when. An *epoch* starts at each drain; the export, the bundle and the import count
  only inside the epoch they were made in. After an undrain nothing from the old epoch stands:
  the next run drains again, exports again, and an older bundle is never imported. A site that
  already passed an import in an older epoch is refused (`stale-import`): it cannot take another.
- Whether the demo is closed is asked of the broker (the drain is idempotent) before every step
  that relies on it, never assumed from an earlier run.
- After a lost reply or a death the tenant host is asked `import-status` first: `passed` for this
  promotion, with the import sent in this epoch, carries on; anything unreadable stops and never
  imports again.
- The request, tenant, demo, slot and hostname are those of the stored approval, checked when a
  step starts and again at each host answer.
- The demo is undrained after a failure before PROMOTED, and also when a host stays unavailable
  past `UNAVAILABLE_LIMIT`; but never once publishing may have happened (a `publish-attempt` is
  in the ledger), and an undrain that was cut short is sent again until it is confirmed.

The held mail is released before publishing, not after: `release-mail` sends `restack` once the
import has passed and the first dump is taken, with the same stack on the provider's own `SMTP`
transport. A promoted stack holds `mail__transport` at `stub` until then (`renderComposeFile` in
`tenantEntryHost.ts`), so the import's own transactional mail is discarded; newsletters go by
another path that this does not hold. `publish-hostnames` depends on the release.

The release is committed before anything is sent: `release-mail` appends `publish-attempt` to the
ledger first, as `publish-hostnames` does. From then on the demo stays closed, even when the host was
sent nothing: a refused or failed release is never reopened, nothing is imported again, and the next
pass carries the move on. A person is alerted after three stops. A failure before `publish-attempt`
is an ordinary failed step, and the demo reopens.

The restack is sent once. The adapter returns when the host has accepted it; the step then records
`mail-release-sent` in the ledger and ends its pass as pending. Each later pass asks the host for the
unit's state (`status`, read fresh) and sends nothing: `active` completes the step; `failed` stops the
move for a person, since a restart does not start a failed unit; any other state, or none, is pending
until one hour after `mail-release-sent`, and after that stops the move, naming the last state. A
pending step is not a stop: it alerts nothing, counts nothing and reopens nothing.

Within one pass a second restack is never sent: a lost or failed reply counts as one stop and ends the
pass, and the next pass sends the restack once more, so a host that keeps failing alerts a person at
the third stop. A death between the host's
acceptance and the `mail-release-sent` record does the same on the next pass. A host that refuses the
restack, or says the unit is not running (`not restarted`), stops the move.

A host that does not print `unit=` is refused before anything is sent.

The host must accept the `stub` to `SMTP` change to `mail__transport` first; until it does,
`restack` refuses with `frozen-setting`.

`record-promoted` is the controller's own record (`ProvisioningStore.markPromoted`), taken only
when the import passed and the first dump and the publication are recorded; a refusal of it is an
error. The portal's lifecycle retires the demo's name and resets its slot after it reads
PROMOTED; this module does neither.

No bundle byte or key goes into a log, an error or a state record. The controller holds only the
one-time public key and the encrypted bundle, which it spools to disk until the import has passed.

