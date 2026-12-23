-- The hold on a trial whose customer has asked to move it to a paid plan. Additive: one new
-- table, its triggers, policies and column grants. Nothing an existing table holds changes.
-- Append-only for every login: a `held` row, then at most one `released` row for it.
-- It also replaces `portal.expire_signups` (0039), so a sign-up that once asked for an upgrade can be
-- let go: its hold rows are deleted by the sweep, and the frozen trigger allows that one delete only.
CREATE TABLE IF NOT EXISTS "portal"."demo_upgrade_hold" (
	"hold_event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hold_id" uuid NOT NULL,
	"demo_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "demo_upgrade_hold_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id"),
	CONSTRAINT "demo_upgrade_hold_tenant_id_tenant_register_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "portal"."tenant_register"("tenant_id"),
	CONSTRAINT "demo_upgrade_hold_kind_known" CHECK ("kind" IN ('held', 'released')),
	CONSTRAINT "demo_upgrade_hold_shape" CHECK (
		("kind" = 'held' AND "reason" IS NULL AND "hold_event_id" = "hold_id")
		OR ("kind" = 'released' AND "reason" IN ('controller-not-recorded', 'promotion-recorded', 'erasure-requested') AND "hold_event_id" <> "hold_id")
	)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "demo_upgrade_hold_one_held" ON "portal"."demo_upgrade_hold" ("hold_id") WHERE "kind" = 'held';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "demo_upgrade_hold_one_release" ON "portal"."demo_upgrade_hold" ("hold_id") WHERE "kind" = 'released';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "demo_upgrade_hold_by_demo" ON "portal"."demo_upgrade_hold" ("demo_id");--> statement-breakpoint
-- Writes a hold only for the tenant's own trial, and only while the demo is LIVE or EXTENDED.
-- The demo's advisory lock is taken here too, so the check and the write cannot interleave with
-- the sweep's expiry, which takes the same lock (see ProvisionerDb.append).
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
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."demo_upgrade_hold_guard"() FROM PUBLIC;--> statement-breakpoint
DROP TRIGGER IF EXISTS "demo_upgrade_hold_guard" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE TRIGGER "demo_upgrade_hold_guard" BEFORE INSERT ON "portal"."demo_upgrade_hold" FOR EACH ROW EXECUTE FUNCTION "portal"."demo_upgrade_hold_guard"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "portal"."demo_upgrade_hold_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- The one exception: the sweep of a sign-up that never reached approval may delete the hold rows of
	-- its own tenant, in the one statement of portal.expire_signups that sets the tenant for it. Only the
	-- definer of that function (its owner, running it) may do so; a login that sets the same setting does not.
	IF TG_OP = 'DELETE' AND current_setting('portal.signup_expiry', true) = OLD.tenant_id::text
	   AND current_user = (
	     SELECT r.rolname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
	      WHERE p.oid = 'portal.expire_signups(uuid[])'::regprocedure
	   ) THEN
		RETURN OLD;
	END IF;
	RAISE EXCEPTION 'a hold is never changed or deleted' USING ERRCODE = 'check_violation';
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "demo_upgrade_hold_frozen" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE TRIGGER "demo_upgrade_hold_frozen" BEFORE UPDATE OR DELETE ON "portal"."demo_upgrade_hold" FOR EACH ROW EXECUTE FUNCTION "portal"."demo_upgrade_hold_frozen"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "demo_upgrade_hold_no_truncate" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE TRIGGER "demo_upgrade_hold_no_truncate" BEFORE TRUNCATE ON "portal"."demo_upgrade_hold" FOR EACH STATEMENT EXECUTE FUNCTION "portal"."demo_upgrade_hold_frozen"();--> statement-breakpoint
-- The sweep of an unapproved sign-up (0039), with the hold rows of the tenant it expires deleted first.
DROP FUNCTION portal.expire_signups(uuid[]);
--> statement-breakpoint
CREATE FUNCTION portal.expire_signups(p_approved uuid[]) RETURNS TABLE (freed integer, held_back integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- How long a sign-up that was never approved or paid is kept. The one place it is set.
  signup_expiry constant interval := interval '30 days';
  v_tenant uuid;
  v_account uuid;
  v_org text;
  v_key text;
  v_placed boolean;
  v_requested_at timestamp with time zone;
BEGIN
  -- Refused before anything is read: a missing list, or a null in it, would let nothing be judged.
  IF p_approved IS NULL OR EXISTS (SELECT 1 FROM unnest(p_approved) AS x WHERE x IS NULL) THEN
    RAISE EXCEPTION 'the list of approved tenants is missing or holds a null'
      USING ERRCODE = 'null_value_not_allowed', CONSTRAINT = 'signup_expiry_list_known';
  END IF;
  freed := 0;
  held_back := 0;
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));

  FOR v_tenant IN
    SELECT r.tenant_id
      FROM portal.tenant_register AS r
      JOIN portal.account AS a ON a.account_id = r.account_id
     WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
       AND a.signup_key IS NOT NULL
       AND (r.created_at <= now() - signup_expiry
            OR EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e
                        WHERE e.tenant_id = r.tenant_id AND e.status = 'requested'))
       AND NOT (r.tenant_id = ANY (p_approved))
       AND NOT EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = r.tenant_id)
       AND NOT EXISTS (
         SELECT 1 FROM portal.tenant_billing AS b
          WHERE b.tenant_id = r.tenant_id AND b.payment_state = 'paid'
       )
     ORDER BY r.created_at, r.tenant_id
  LOOP
    -- Win the register row, then the billing row, and read everything again from there.
    SELECT r.account_id, a.identity_org_id, a.signup_key,
           (r.ring IS NOT NULL OR r.host IS NOT NULL OR r.slot IS NOT NULL
            OR r.app_host_port IS NOT NULL OR r.app_host_uid IS NOT NULL
            OR r.state_folder IS NOT NULL OR r.media_folder IS NOT NULL
            OR r.media_bucket IS NOT NULL OR r.image_digest IS NOT NULL)
      INTO v_account, v_org, v_key, v_placed
      FROM portal.tenant_register AS r
      JOIN portal.account AS a ON a.account_id = r.account_id
     WHERE r.tenant_id = v_tenant
       AND r.kind = 'REAL' AND r.tenant_name IS NOT NULL
       AND a.signup_key IS NOT NULL
       AND (r.created_at <= now() - signup_expiry
            OR EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e
                        WHERE e.tenant_id = r.tenant_id AND e.status = 'requested'))
       FOR UPDATE OF r;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    PERFORM 1 FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant FOR UPDATE;
    IF v_tenant = ANY (p_approved)
       OR EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = v_tenant)
       OR EXISTS (
         SELECT 1 FROM portal.tenant_billing AS b
          WHERE b.tenant_id = v_tenant AND b.payment_state = 'paid'
       ) THEN
      CONTINUE;
    END IF;
    IF v_placed OR v_org <> 'pending:' || v_key THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;
    -- A request to erase and an invoice reference, or a customer marked overdue: money may be
    -- on its way or owed, and this row is the only record of it. The two are typed on separate
    -- forms, so either one alone is enough. Held back at any age, and the request stays.
    IF EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e
                WHERE e.tenant_id = v_tenant AND e.status = 'requested')
       AND EXISTS (SELECT 1 FROM portal.tenant_billing AS b
                    WHERE b.tenant_id = v_tenant
                      AND (b.billing_reference IS NOT NULL OR b.payment_state <> 'unpaid')) THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;

    -- An open upgrade hold on the sign-up's trial: the customer asked for the paid plan and it is not
    -- yet decided, so the sign-up is held back at any age and its hold row is kept.
    IF EXISTS (
      SELECT 1 FROM portal.demo_upgrade_hold AS h
       WHERE h.tenant_id = v_tenant AND h.kind = 'held'
         AND NOT EXISTS (SELECT 1 FROM portal.demo_upgrade_hold AS r
                          WHERE r.hold_id = h.hold_id AND r.kind = 'released')
    ) THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;

    BEGIN
      -- A request in state `requested` is taken here and what is owed is kept. A request in
      -- any other state stays, and the foreign key holds the sign-up back as before.
      v_requested_at := NULL;
      DELETE FROM portal.tenant_erasure_request AS e
       WHERE e.tenant_id = v_tenant AND e.status = 'requested'
       RETURNING e.requested_at INTO v_requested_at;
      IF v_requested_at IS NOT NULL THEN
        INSERT INTO portal.erasure_owed (signup_key, requested_at) VALUES (v_key, v_requested_at)
        ON CONFLICT (signup_key) DO UPDATE
          SET requested_at = LEAST(portal.erasure_owed.requested_at, EXCLUDED.requested_at);
      END IF;
      -- What the customer wrote in the portal while they waited.
      DELETE FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant;
      DELETE FROM portal.document_acceptance AS d WHERE d.tenant_id = v_tenant;
      DELETE FROM portal.moderation_setting AS m WHERE m.tenant_id = v_tenant;
      DELETE FROM portal.support_access_request AS s WHERE s.tenant_id = v_tenant;
      DELETE FROM portal.professional_enquiry AS e WHERE e.tenant_id = v_tenant;
      -- A hold row names this tenant's register row, so it goes first. Only the frozen trigger's
      -- exception for this one statement lets it go (see demo_upgrade_hold_frozen).
      PERFORM set_config('portal.signup_expiry', v_tenant::text, true);
      DELETE FROM portal.demo_upgrade_hold AS u WHERE u.tenant_id = v_tenant;
      DELETE FROM portal.tenant_history AS h WHERE h.tenant_id = v_tenant;
      DELETE FROM portal.tenant_register AS r WHERE r.tenant_id = v_tenant;
      DELETE FROM portal.account AS a
       WHERE a.account_id = v_account
         AND NOT EXISTS (SELECT 1 FROM portal.tenant_register AS o WHERE o.account_id = a.account_id);
      freed := freed + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      -- Another record names this tenant: everything above is undone, and it is kept.
      held_back := held_back + 1;
    END;
  END LOOP;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.expire_signups(uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION portal.expire_signups(uuid[]) TO portal_owner;
--> statement-breakpoint
-- H5: an end request is refused while a hold is open on the demo, so it is never recorded as done
-- when the sweep would refuse it. The refusal names the open hold; the front door shows its placeholder.
CREATE OR REPLACE FUNCTION "portal"."demo_end_request_held_guard"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended('portal.demo_hold:' || NEW.demo_id::text, 0));
	IF EXISTS (
		SELECT 1 FROM portal.demo_upgrade_hold h
		WHERE h.demo_id = NEW.demo_id AND h.kind = 'held'
		AND NOT EXISTS (SELECT 1 FROM portal.demo_upgrade_hold r WHERE r.hold_id = h.hold_id AND r.kind = 'released')
	) THEN
		RAISE EXCEPTION 'upgrade-hold-open' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."demo_end_request_held_guard"() FROM PUBLIC;--> statement-breakpoint
DROP TRIGGER IF EXISTS "demo_end_request_held_guard" ON "portal"."demo_end_request";--> statement-breakpoint
CREATE TRIGGER "demo_end_request_held_guard" BEFORE INSERT ON "portal"."demo_end_request" FOR EACH ROW EXECUTE FUNCTION "portal"."demo_end_request_held_guard"();--> statement-breakpoint
-- The controller's PROMOTED mark ends every open hold on the demo its approval names. A failed
-- or approved-but-not-promoted request does not end it.
CREATE OR REPLACE FUNCTION "portal"."demo_upgrade_hold_release_on_promotion"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	IF NEW.kind = 'promoted' THEN
		INSERT INTO portal.demo_upgrade_hold (hold_id, demo_id, tenant_id, kind, reason)
		SELECT h.hold_id, h.demo_id, h.tenant_id, 'released', 'promotion-recorded'
		FROM portal.demo_upgrade_hold h
		JOIN portal.move_approval a ON a.demo_id = h.demo_id
		WHERE a.approval_id = NEW.approval_id AND h.kind = 'held'
		AND NOT EXISTS (SELECT 1 FROM portal.demo_upgrade_hold r WHERE r.hold_id = h.hold_id AND r.kind = 'released')
		ORDER BY h.hold_id
		ON CONFLICT DO NOTHING;
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."demo_upgrade_hold_release_on_promotion"() FROM PUBLIC;--> statement-breakpoint
DROP TRIGGER IF EXISTS "controller_fact_release_hold" ON "portal"."controller_fact";--> statement-breakpoint
CREATE TRIGGER "controller_fact_release_hold" AFTER INSERT ON "portal"."controller_fact" FOR EACH ROW EXECUTE FUNCTION "portal"."demo_upgrade_hold_release_on_promotion"();--> statement-breakpoint
ALTER TABLE "portal"."demo_upgrade_hold" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS "tenant_isolation" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."demo_upgrade_hold" AS PERMISSIVE FOR ALL TO portal_tenant USING ("portal"."demo_upgrade_hold"."tenant_id" = public.bound_tenant()) WITH CHECK ("portal"."demo_upgrade_hold"."tenant_id" = public.bound_tenant());--> statement-breakpoint
DROP POLICY IF EXISTS "provisioner_read" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."demo_upgrade_hold" AS PERMISSIVE FOR SELECT TO portal_provisioner USING (true);--> statement-breakpoint
-- The customer's login writes a hold and its release, and reads its own rows to find an open one.
-- The sweep's login reads the holds to decide whether a demo may expire. Nobody else holds anything.
GRANT INSERT ("hold_event_id", "hold_id", "demo_id", "tenant_id", "kind", "reason") ON "portal"."demo_upgrade_hold" TO portal_tenant;--> statement-breakpoint
GRANT SELECT ("hold_event_id", "hold_id", "demo_id", "tenant_id", "kind") ON "portal"."demo_upgrade_hold" TO portal_tenant;--> statement-breakpoint
GRANT SELECT ("hold_id", "demo_id", "kind") ON "portal"."demo_upgrade_hold" TO portal_provisioner;--> statement-breakpoint
-- The owner reads the open holds, with their age, to list them and to approve an upgrade only while its hold is open. No write.
GRANT SELECT ("hold_id", "demo_id", "tenant_id", "kind", "recorded_at") ON "portal"."demo_upgrade_hold" TO portal_owner;--> statement-breakpoint
DROP POLICY IF EXISTS "owner_read" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE POLICY "owner_read" ON "portal"."demo_upgrade_hold" AS PERMISSIVE FOR SELECT TO portal_owner USING (true);
-- The owner's list of open holds shows each held trial's slot. The owner has no read of the
-- slot table (its boundary is pinned by controllerFact), so this definer function returns the slot of those
-- demos it is given whose hold is open, and nothing else; the owner reads through it, never the table.
CREATE OR REPLACE FUNCTION "portal"."held_demo_slots"(p_demo_ids uuid[]) RETURNS TABLE (demo_id uuid, slot integer) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT b.demo_id, b.slot FROM portal.demo_slot_binding AS b
   WHERE b.demo_id = ANY (p_demo_ids)
     AND EXISTS (
       SELECT 1 FROM portal.demo_upgrade_hold AS h
        WHERE h.demo_id = b.demo_id AND h.kind = 'held'
          AND NOT EXISTS (SELECT 1 FROM portal.demo_upgrade_hold AS r
                           WHERE r.hold_id = h.hold_id AND r.kind = 'released')
     )
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."held_demo_slots"(uuid[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "portal"."held_demo_slots"(uuid[]) TO portal_owner;
