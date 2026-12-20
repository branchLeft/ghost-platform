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

`record-promoted` is the controller's own record (`ProvisioningStore.markPromoted`), taken only
when the import passed and the first dump and the publication are recorded; a refusal of it is an
error. The portal's lifecycle retires the demo's name and resets its slot after it reads
PROMOTED; this module does neither.

No bundle byte or key goes into a log, an error or a state record. The controller holds only the
one-time public key and the encrypted bundle, which it spools to disk until the import has passed.

