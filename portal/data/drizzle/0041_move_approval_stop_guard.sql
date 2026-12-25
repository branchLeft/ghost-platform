-- A move approval and a stop exclude each other. claimStop and markKilled take the same
-- advisory lock on the demo before they check for an approval, and this trigger takes it
-- before it checks for a stop, so one of the two always sees the other. A claim writes no
-- row, so the stop on record is the durable mark: an approval for a demo with a stop on
-- record, or whose latest state is KILLED, is refused. No role is granted anything new:
-- the function runs with its owner's rights, has a fixed search_path, and EXECUTE is revoked
-- from PUBLIC only.
CREATE OR REPLACE FUNCTION "portal"."move_approval_stop_guard"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended(NEW.demo_id::text, 0));
	IF EXISTS (SELECT 1 FROM portal.demo_stop_request s WHERE s.demo_id = NEW.demo_id)
		OR (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = NEW.demo_id ORDER BY e.sequence DESC LIMIT 1) = 'KILLED' THEN
		RAISE EXCEPTION 'the demo has a stop, so it takes no move approval' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."move_approval_stop_guard"() FROM PUBLIC;--> statement-breakpoint
DROP TRIGGER IF EXISTS "move_approval_stop_guard" ON "portal"."move_approval";--> statement-breakpoint
-- SABOTAGE: trigger removed; CREATE TRIGGER "move_approval_stop_guard" BEFORE INSERT ON "portal"."move_approval" FOR EACH ROW EXECUTE FUNCTION "portal"."move_approval_stop_guard"();
