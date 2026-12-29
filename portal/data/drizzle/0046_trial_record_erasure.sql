-- A trial's record holds a visitor's address and what they wrote. 30 days after the trial
-- ended, for somebody who did not become a customer, the record and everything that hangs
-- from it is erased: the request, the request to extend, the request to end, the binding to a
-- place and the history of states. Nobody clicks anything: the owner console's timer calls
-- this function.
--
-- Ended means PURGED, FAILED or KILLED. The 30 days start when that was recorded, and are set
-- here alone: the function takes no argument, so no caller can shorten them. The two other
-- states with no way out are left alone. FROZEN may be evidence; PROMOTED is a customer's.
-- A request still waiting for a place has not ended, however old it is.
--
-- Not touched: a trial a register row names, and any trial of a person who has an account
-- here, approved or not. An abandoned sign-up is let go by its own rule (migration 0030), and
-- its trial by this one after that.
--
-- Held back and counted: a trial whose site may still be there (its address is not retired,
-- or it is PURGED and still bound to a place), because the content has to be gone before the
-- record of whose it was; and one that any other record names (the foreign key refuses).
--
-- The random label of the trial's address stays in the hostname register with the trial's
-- opaque id: an address is never given twice. Neither says who the person was.
--
-- What each day's runs did is kept as counts in `portal.trial_erasure_day`.
CREATE TABLE "portal"."trial_erasure_day" (
	"day" date PRIMARY KEY NOT NULL,
	"erased" integer NOT NULL,
	"held_back" integer NOT NULL,
	"ran_at" timestamp with time zone NOT NULL,
	CONSTRAINT "trial_erasure_day_counts" CHECK ("portal"."trial_erasure_day"."erased" >= 0 AND "portal"."trial_erasure_day"."held_back" >= 0)
);
--> statement-breakpoint
REVOKE ALL ON TABLE "portal"."trial_erasure_day" FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION portal.erase_ended_trials() RETURNS TABLE (erased integer, held_back integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- How long a trial's record is kept after the trial ended. The one place it is set.
  trial_retention constant interval := interval '30 days';
  -- The states of a trial that has ended, and whose record may go.
  ended constant text[] := ARRAY['PURGED', 'FAILED', 'KILLED'];
  v_demo uuid;
  v_state text;
BEGIN
  erased := 0;
  held_back := 0;
  -- The lock a sign-up takes, so nobody becomes a customer while their trial is judged.
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));

  FOR v_demo, v_state IN
    SELECT r.demo_id, e.to_state
      FROM portal.demo_request AS r
      JOIN LATERAL (
        SELECT s.to_state, s.recorded_at
          FROM portal.demo_state_event AS s
         WHERE s.demo_id = r.demo_id
         ORDER BY s.sequence DESC
         LIMIT 1
      ) AS e ON true
     WHERE e.to_state = ANY (ended)
       AND e.recorded_at <= now() - trial_retention
       AND NOT EXISTS (SELECT 1 FROM portal.tenant_register AS t WHERE t.demo_id = r.demo_id)
       AND NOT EXISTS (
         SELECT 1 FROM portal.account AS a
          WHERE a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
       )
     ORDER BY e.recorded_at, r.demo_id
       FOR UPDATE OF r
  LOOP
    IF EXISTS (
         SELECT 1 FROM portal.hostname_register AS h
          WHERE h.demo_id = v_demo
            AND NOT EXISTS (SELECT 1 FROM portal.hostname_retirement AS x WHERE x.label = h.label)
       )
       OR (v_state = 'PURGED'
           AND EXISTS (SELECT 1 FROM portal.demo_slot_binding AS b WHERE b.demo_id = v_demo)) THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;

    BEGIN
      DELETE FROM portal.demo_extension_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_end_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_slot_binding AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_state_event AS x WHERE x.demo_id = v_demo;
      erased := erased + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      -- Another record names this trial: everything above is undone, and it is kept.
      held_back := held_back + 1;
    END;
  END LOOP;

  INSERT INTO portal.trial_erasure_day AS d (day, erased, held_back, ran_at)
  VALUES ((now() AT TIME ZONE 'UTC')::date, erased, held_back, now())
  ON CONFLICT ON CONSTRAINT trial_erasure_day_pkey DO UPDATE
    SET erased = d.erased + EXCLUDED.erased,
        held_back = EXCLUDED.held_back,
        ran_at = EXCLUDED.ran_at;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.erase_ended_trials() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION portal.erase_ended_trials() TO portal_owner;
