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
-- Held back and counted: a trial whose site may still be there (its address is not retired),
-- because the content has to be gone before the record of whose it was; and one that a row of
-- another table names by a foreign key, which refuses. A place still bound holds nothing back:
-- PURGED is recorded only once the place was reset, and nothing tries a failed unbinding again.
--
-- The random label of the trial's address stays in the hostname register with the trial's
-- opaque id: an address is never given twice. Neither says who the person was.
--
-- What each day's runs did is kept as counts in `portal.trial_erasure_day`.
--
-- The address leaves the record, but not the rule that a second trial needs the owner. Erasing
-- a trial also keeps a coded mark of its address in `portal.trial_erasure_mark`: a keyed
-- SHA-256 of the address, the key being the one row of `portal.trial_mark_key`, which only the
-- definer functions read. A new request for a marked address is refused, as one for a PURGED
-- trial is. A mark is kept for `mark_retention` after its erasure, then goes. That period is a
-- proposal awaiting the owner's ruling on branchLeft/workspace#6005.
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
-- The key of the coded marks: one row, made here, read by no role. Only the definer functions
-- below use it, so it is not a secret from whoever can read the whole database (see the README).
CREATE TABLE "portal"."trial_mark_key" (
	"id" boolean PRIMARY KEY NOT NULL DEFAULT true,
	"key" text NOT NULL,
	CONSTRAINT "trial_mark_key_one_row" CHECK ("portal"."trial_mark_key"."id"),
	CONSTRAINT "trial_mark_key_shape" CHECK ("portal"."trial_mark_key"."key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
REVOKE ALL ON TABLE "portal"."trial_mark_key" FROM PUBLIC;
--> statement-breakpoint
INSERT INTO "portal"."trial_mark_key" ("id", "key")
VALUES (true, encode(sha256(convert_to(gen_random_uuid()::text || ':' || gen_random_uuid()::text, 'UTF8')), 'hex'));
--> statement-breakpoint
-- One mark per erased trial address: a keyed hash of the address, never the address itself.
CREATE TABLE "portal"."trial_erasure_mark" (
	"mark" text PRIMARY KEY NOT NULL,
	"erased_at" timestamp with time zone NOT NULL,
	CONSTRAINT "trial_erasure_mark_shape" CHECK ("portal"."trial_erasure_mark"."mark" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
REVOKE ALL ON TABLE "portal"."trial_erasure_mark" FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION portal.trial_address_mark(address text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text;
BEGIN
  SELECT k.key INTO STRICT v_key FROM portal.trial_mark_key AS k;
  RETURN encode(sha256(convert_to(v_key || ':' || address, 'UTF8')), 'hex');
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.trial_address_mark(text) FROM PUBLIC;
--> statement-breakpoint
-- A new trial request for an address whose trial was erased is refused, as one for a PURGED
-- trial is: the owner rules on it. It takes the lock the erasure takes, so the two never overlap.
CREATE FUNCTION portal.demo_request_erased_mark() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));
  IF EXISTS (
    SELECT 1 FROM portal.trial_erasure_mark AS m
     WHERE m.mark = portal.trial_address_mark(NEW.verified_address)
  ) THEN
    RAISE EXCEPTION 'this address had a trial that was erased; the owner rules on a new one'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'demo_request_erased_mark';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.demo_request_erased_mark() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER demo_request_erased_mark BEFORE INSERT ON portal.demo_request
  FOR EACH ROW EXECUTE FUNCTION portal.demo_request_erased_mark();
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
  -- How long a coded mark of an erased address is kept. PROPOSED, awaiting the owner (branchLeft/workspace#6005).
  mark_retention constant interval := interval '2 years';
  v_demo uuid;
  v_address text;
  v_claim_open boolean;
BEGIN
  erased := 0;
  held_back := 0;
  -- The lock a sign-up takes, so nobody becomes a customer while their trial is judged.
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));
  DELETE FROM portal.trial_erasure_mark AS m WHERE m.erased_at <= now() - mark_retention;

  FOR v_demo IN
    SELECT r.demo_id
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
       ) THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;

    BEGIN
      SELECT r.verified_address, r.claim_open INTO STRICT v_address, v_claim_open
        FROM portal.demo_request AS r WHERE r.demo_id = v_demo;
      DELETE FROM portal.demo_extension_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_end_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_stop_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_slot_binding AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_request AS x WHERE x.demo_id = v_demo;
      DELETE FROM portal.demo_state_event AS x WHERE x.demo_id = v_demo;
      -- The coded mark of the address: a second trial for it needs the owner. A FAILED trial
      -- left its claim closed, and its address may ask again at once (ruling C11), so it gets none.
      IF v_claim_open THEN
        INSERT INTO portal.trial_erasure_mark AS m (mark, erased_at)
        VALUES (portal.trial_address_mark(v_address), now())
        ON CONFLICT (mark) DO UPDATE SET erased_at = EXCLUDED.erased_at;
      END IF;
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
