-- A signed-in customer reads the state, end date and address of their own demo
-- Additive: row security is switched on for two tables, and each
-- existing role that reads or writes them gets a policy that admits what it had
-- before. The owner role bypasses row security by attribute and needs none.
--
-- 1. portal.demo_state_event and portal.hostname_register: row security on. The
--    provisioner (no bypass) gets the select and insert it had, as permissive
--    policies that admit every row, so its statements read and write as before.
--    The controller and the provisioning API (no bypass) hold a select on the
--    label and demo id of portal.hostname_register (0032); each gets a permissive
--    select policy that admits every row, so their reads are unchanged. The owner
--    role bypasses row security by attribute and needs none.
-- 2. The front door (portal_prospect) reads a row only when the demo's request
--    names the address the session bound (public.bound_address(), migration
--    0012). Nothing bound admits no row. Its own_request policy on demo_request
--    limits the subquery that finds those demos to the same address.
-- 3. Column grants, to the front door alone: the state, the lease end and the
--    demo id from demo_state_event; the label and demo id from hostname_register;
--    the verified address from demo_request, which the policy reads. No write.
ALTER TABLE "portal"."demo_state_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."hostname_register" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."demo_state_event" AS PERMISSIVE FOR SELECT TO "portal_provisioner" USING (true);--> statement-breakpoint
CREATE POLICY "provisioner_insert" ON "portal"."demo_state_event" AS PERMISSIVE FOR INSERT TO "portal_provisioner" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "own_demo_state" ON "portal"."demo_state_event" AS PERMISSIVE FOR SELECT TO "portal_prospect" USING ("portal"."demo_state_event"."demo_id" IN (SELECT r.demo_id FROM portal.demo_request r WHERE r.verified_address = public.bound_address()));--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."hostname_register" AS PERMISSIVE FOR SELECT TO "portal_provisioner" USING (true);--> statement-breakpoint
CREATE POLICY "provisioner_insert" ON "portal"."hostname_register" AS PERMISSIVE FOR INSERT TO "portal_provisioner" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "own_demo_label" ON "portal"."hostname_register" AS PERMISSIVE FOR SELECT TO "portal_prospect" USING ("portal"."hostname_register"."demo_id" IN (SELECT r.demo_id FROM portal.demo_request r WHERE r.verified_address = public.bound_address()));--> statement-breakpoint
GRANT SELECT ("demo_id", "sequence", "to_state", "lease_ends_at") ON "portal"."demo_state_event" TO portal_prospect;--> statement-breakpoint
CREATE POLICY "controller_read" ON "portal"."hostname_register" AS PERMISSIVE FOR SELECT TO "portal_controller" USING (true);--> statement-breakpoint
CREATE POLICY "provisioning_api_read" ON "portal"."hostname_register" AS PERMISSIVE FOR SELECT TO "portal_provisioning_api" USING (true);--> statement-breakpoint
GRANT SELECT ("demo_id", "label") ON "portal"."hostname_register" TO portal_prospect;--> statement-breakpoint
GRANT SELECT ("verified_address") ON "portal"."demo_request" TO portal_prospect;
