-- The customer's trial page says "no end date" for a trial the owner gave none (0051), rather
-- than the stored end, which the trial still has and which is then in the past. The front door
-- (portal_prospect) reads only the demo id of such a row, and only for its own demo: the same
-- condition as own_request and own_demo_state (0049). Additive: one column grant and one row
-- policy. No write, and the owner's and the reaper's grants are unchanged.
GRANT SELECT ("demo_id") ON "portal"."demo_open_term" TO portal_prospect;--> statement-breakpoint
CREATE POLICY "own_open_term" ON "portal"."demo_open_term" AS PERMISSIVE FOR SELECT TO "portal_prospect" USING ("portal"."demo_open_term"."demo_id" IN (SELECT r.demo_id FROM portal.demo_request r WHERE r.verified_address = public.bound_address()));
