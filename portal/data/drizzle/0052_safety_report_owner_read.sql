-- The portal admin account (portal_owner) reads the owner's safety reports, so the
-- control plane's collector can write one recorded-report series per row (#5836).
-- Additive: one column grant and nothing else. No policy, no change to the table,
-- its append-only guard or its insert grant.
--
-- portal_owner is a BYPASSRLS role (provision/manifest.ts, ownerRole), so row security
-- does not apply to it and it needs no SELECT policy. The read is limited to the
-- five columns the collector uses; recorded_by_login and safety_report_id stay unreadable.
-- No UPDATE or DELETE is granted: the trigger from 0047 refuses both for every login.
GRANT SELECT ("site_label", "item_number", "outcome", "report_made_at", "recorded_at") ON "portal"."safety_report" TO portal_owner;
