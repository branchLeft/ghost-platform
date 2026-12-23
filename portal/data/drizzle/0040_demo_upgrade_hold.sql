-- The hold on a trial whose customer has asked to move it to a paid plan. Additive: one new
-- table, its triggers, policies and column grants. Nothing an existing table holds changes.
-- Append-only for every login: a `held` row, then at most one `released` row for it.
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
	RAISE EXCEPTION 'a hold is never changed or deleted' USING ERRCODE = 'check_violation';
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "demo_upgrade_hold_frozen" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE TRIGGER "demo_upgrade_hold_frozen" BEFORE UPDATE OR DELETE ON "portal"."demo_upgrade_hold" FOR EACH ROW EXECUTE FUNCTION "portal"."demo_upgrade_hold_frozen"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "demo_upgrade_hold_no_truncate" ON "portal"."demo_upgrade_hold";--> statement-breakpoint
CREATE TRIGGER "demo_upgrade_hold_no_truncate" BEFORE TRUNCATE ON "portal"."demo_upgrade_hold" FOR EACH STATEMENT EXECUTE FUNCTION "portal"."demo_upgrade_hold_frozen"();--> statement-breakpoint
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
