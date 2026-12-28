-- The customer's hold is refused while the owner's stop is on record. A stop recorded first, then a
-- hold, would leave the trial stuck: claimStop refuses it while the hold is open, and the hold is only
-- ended by the customer's erasure request. The hold guard below takes the demo's hold lock (the same key
-- requestDemoStop takes, see 0040), so a stop and a hold cannot interleave: whichever lands second is refused.
-- Replaces portal.demo_upgrade_hold_guard (0040) with the one added check; nothing else changes.
CREATE OR REPLACE FUNCTION "portal"."demo_upgrade_hold_guard"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	latest_state text;
BEGIN
	IF NEW.kind = 'held' THEN
		PERFORM pg_advisory_xact_lock(hashtextextended('portal.demo_hold:' || NEW.demo_id::text, 0));
		IF NOT EXISTS (
			SELECT 1 FROM portal.tenant_register g
			WHERE g.tenant_id = NEW.tenant_id AND g.demo_id = NEW.demo_id
		) THEN
			RAISE EXCEPTION 'not-a-trial' USING ERRCODE = 'check_violation';
		END IF;
		SELECT e.to_state INTO latest_state FROM portal.demo_state_event e
		WHERE e.demo_id = NEW.demo_id ORDER BY e.sequence DESC LIMIT 1;
		IF latest_state IS DISTINCT FROM 'LIVE' AND latest_state IS DISTINCT FROM 'EXTENDED' THEN
			RAISE EXCEPTION 'too-late' USING ERRCODE = 'check_violation';
		END IF;
		-- A trial the owner has asked to stop is no longer held: its stop is on record, and the stop worker
		-- carries it out. Refused under the same lock that requestDemoStop takes for its own hold check.
		IF EXISTS (SELECT 1 FROM portal.demo_stop_request s WHERE s.demo_id = NEW.demo_id) THEN
			RAISE EXCEPTION 'too-late' USING ERRCODE = 'check_violation';
		END IF;
		-- M2: a trial whose customer has asked for erasure is no longer kept for an upgrade. The erasure
		-- request takes this same lock before it ends the open holds, so this check and that end cannot
		-- interleave.
		IF EXISTS (SELECT 1 FROM portal.tenant_erasure_request e WHERE e.tenant_id = NEW.tenant_id) THEN
			RAISE EXCEPTION 'too-late' USING ERRCODE = 'check_violation';
		END IF;
	ELSE
		-- A release names its own held row, the same demo and tenant. The promotion reason is
		-- written only by the trigger on the controller's PROMOTED mark, never by a login. Inside
		-- this trigger the depth is 1 for a login's own insert and 2 when the controller's trigger
		-- made it, so a depth below 2 is a login's insert.
		IF NEW.reason = 'promotion-recorded' AND pg_trigger_depth() < 2 THEN
			RAISE EXCEPTION 'promotion-recorded is written by the controller mark only' USING ERRCODE = 'check_violation';
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM portal.demo_upgrade_hold h
			WHERE h.hold_event_id = NEW.hold_id AND h.kind = 'held'
			AND h.demo_id = NEW.demo_id AND h.tenant_id = NEW.tenant_id
		) THEN
			RAISE EXCEPTION 'the release does not fit an open hold' USING ERRCODE = 'check_violation';
		END IF;
	END IF;
	RETURN NEW;
END
$$;
