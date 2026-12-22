-- Migration 0031 (main) created this portal's first move-approval tables: a
-- demo_name shape, no demo id, no consent id. They were never released to a
-- customer's data, so this migration replaces them with the full shape. It
-- refuses to run while either table holds a row: replacing a row that exists
-- would destroy the only copy of an approval or a controller mark, and that is
-- an owner decision, not a migration's.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM portal.move_approval) OR EXISTS (SELECT 1 FROM portal.controller_fact) THEN
		RAISE EXCEPTION 'migration 0032 replaces the empty move-approval tables of 0031: rows exist, owner to decide' USING ERRCODE = 'check_violation';
	END IF;
END
$$;--> statement-breakpoint
DROP TABLE IF EXISTS "portal"."controller_fact";--> statement-breakpoint
DROP TABLE IF EXISTS "portal"."move_approval";--> statement-breakpoint
DROP FUNCTION IF EXISTS "portal"."controller_fact_approval_live"();--> statement-breakpoint
-- The facts between the portal and the provisioning controller, in the portal
-- database: the approvals of a demo's move and the controller's marks. Additive and
-- safe to run twice: new tables, one new nullable column, column grants. The release
-- in service keeps working through it; nothing the running release reads or writes
-- changes, and no row of today's tables is touched.
--
-- 1. portal.move_approval: one row per owner approval (demo id, the customer's consent
--    id, time and wording version, the approval's time and expiry in whole seconds, the
--    signature). A fresh approval is a new row. A row is final: the only change any
--    login can make is `live` to `ended`, once; nothing is deleted.
-- 2. portal.controller_fact: the controller's marks, append-only for every login. A
--    failed mark (the step and the reason words are the controller's own) is written
--    once per approval; PROMOTED once per request, and nothing after it. Name facts
--    (published or withdrawn) say which host names a live site uses.
-- 3. portal.tenant_register.promotion_id: the promotion a tenant came from, written
--    by the owner login at approval, once.
-- 4. Column grants, each to the one reader or writer that uses it (see the pull request).
CREATE TABLE IF NOT EXISTS "portal"."move_approval" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"demo_id" uuid NOT NULL,
	"consent_id" uuid NOT NULL,
	"consent_recorded_at" timestamp with time zone NOT NULL,
	"consent_wording_version" text NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"signature" text,
	"state" text NOT NULL,
	CONSTRAINT "move_approval_tenant_id_tenant_register_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "portal"."tenant_register"("tenant_id"),
	CONSTRAINT "move_approval_state_known" CHECK ("state" IN ('live', 'ended')),
	-- Whole seconds: the signature covers these values as text.
	CONSTRAINT "move_approval_whole_seconds" CHECK ("approved_at" = date_trunc('second', "approved_at") AND "expires_at" = date_trunc('second', "expires_at") AND "consent_recorded_at" = date_trunc('second', "consent_recorded_at")),
	-- An approval is good for at most 24 hours; the consent came first.
	CONSTRAINT "move_approval_window" CHECK ("expires_at" > "approved_at" AND "expires_at" <= "approved_at" + interval '24 hours' AND "consent_recorded_at" <= "approved_at"),
	CONSTRAINT "move_approval_wording_version_shape" CHECK (length("consent_wording_version") BETWEEN 1 AND 64),
	-- The approval's SSHSIG text (public); null only where signing is off.
	CONSTRAINT "move_approval_signature_shape" CHECK ("signature" IS NULL OR length("signature") BETWEEN 1 AND 4096)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "move_approval_one_live" ON "portal"."move_approval" ("request_id") WHERE "state" = 'live';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "portal"."controller_fact" (
	"fact_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"request_id" uuid,
	"approval_id" uuid,
	"step" text,
	"reason" text,
	"hostname" text,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "controller_fact_kind_known" CHECK ("kind" IN ('promoted', 'failed', 'name_published', 'name_withdrawn')),
	CONSTRAINT "controller_fact_terminal_shape" CHECK (("kind" IN ('promoted', 'failed')) = ("request_id" IS NOT NULL AND "approval_id" IS NOT NULL)),
	-- The step and reason are words of the controller's own: lower-case letters, digits and
	-- hyphens, at most 64. The database checks the form, not the list, so a new word needs no
	-- migration; a test holds the list and compares it with the controller's code.
	CONSTRAINT "controller_fact_failed_shape" CHECK (
		("kind" = 'failed' AND "step" ~ '^[a-z0-9][a-z0-9-]{0,63}$' AND "reason" ~ '^[a-z0-9][a-z0-9-]{0,63}$')
		OR ("kind" <> 'failed' AND "step" IS NULL AND "reason" IS NULL)
	),
	CONSTRAINT "controller_fact_hostname_shape" CHECK (
		("kind" IN ('name_published', 'name_withdrawn')) = ("hostname" IS NOT NULL)
		AND ("hostname" IS NULL OR "hostname" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')
	)
);--> statement-breakpoint
-- One final mark per approval (failed or PROMOTED), and one PROMOTED per request.
CREATE UNIQUE INDEX IF NOT EXISTS "controller_fact_one_final_per_approval" ON "portal"."controller_fact" ("approval_id") WHERE "kind" IN ('promoted', 'failed');--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "controller_fact_one_promoted" ON "portal"."controller_fact" ("request_id") WHERE "kind" = 'promoted';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "controller_fact_hostname_recorded" ON "portal"."controller_fact" ("hostname", "recorded_at");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN IF NOT EXISTS "promotion_id" uuid;--> statement-breakpoint
-- The demo a customer came from. It is first known at sign-up, from the one demo that subject
-- is running: the demo request and the sign-up carry the same verified subject (the sign-up keeps
-- only its SHA-256, as account.signup_key). The one writer is the trigger below, on the sign-up's
-- insert of the register row, once. It never guesses: the link is made only when exactly one demo
-- of that subject is LIVE at that moment. An ended or failed demo does not count; two live demos,
-- or none, leave it null, and an approval for a tenant with no link is refused in words (see
-- move_approval_guard). Every earlier tenant, and a sign-up with no demo, holds null.
ALTER TABLE "portal"."tenant_register" ADD COLUMN IF NOT EXISTS "demo_id" uuid;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenant_register_demo_id_demo_request_demo_id_fk' AND conrelid = 'portal.tenant_register'::regclass) THEN
		ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id");
	END IF;
END
$$;--> statement-breakpoint
-- Runs with its owner's rights: the sign-up's caller holds no read of the demo requests.
CREATE OR REPLACE FUNCTION "portal"."tenant_register_demo_link"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	IF NEW.demo_id IS NULL AND NEW.account_id IS NOT NULL THEN
		IF (
			SELECT count(*)
			FROM portal.account a
			JOIN portal.demo_request r ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
			WHERE a.account_id = NEW.account_id
			AND (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1) = 'LIVE'
		) = 1 THEN
			SELECT r.demo_id INTO NEW.demo_id
			FROM portal.account a
			JOIN portal.demo_request r ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
			WHERE a.account_id = NEW.account_id
			AND (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1) = 'LIVE';
		END IF;
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."tenant_register_demo_link"() FROM PUBLIC;--> statement-breakpoint
DROP TRIGGER IF EXISTS "tenant_register_demo_link" ON "portal"."tenant_register";--> statement-breakpoint
CREATE TRIGGER "tenant_register_demo_link" BEFORE INSERT ON "portal"."tenant_register" FOR EACH ROW EXECUTE FUNCTION "portal"."tenant_register_demo_link"();--> statement-breakpoint
-- A terminal mark names an approval of its own request (PROMOTED: a live one), and
-- nothing is marked after PROMOTED. Runs as the writer, with the reads it holds.
CREATE OR REPLACE FUNCTION "portal"."controller_fact_insert_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.kind IN ('promoted', 'failed') THEN
		IF NOT EXISTS (
			SELECT 1 FROM portal.move_approval a
			WHERE a.approval_id = NEW.approval_id AND a.request_id = NEW.request_id
			AND (NEW.kind = 'failed' OR a.state = 'live')
		) THEN
			RAISE EXCEPTION 'the approval does not fit this mark' USING ERRCODE = 'check_violation';
		END IF;
		IF EXISTS (SELECT 1 FROM portal.controller_fact f WHERE f.request_id = NEW.request_id AND f.kind = 'promoted') THEN
			RAISE EXCEPTION 'the request is already PROMOTED' USING ERRCODE = 'check_violation';
		END IF;
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "portal"."controller_fact_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'a controller fact is never changed or deleted' USING ERRCODE = 'check_violation';
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "controller_fact_insert_guard" ON "portal"."controller_fact";--> statement-breakpoint
CREATE TRIGGER "controller_fact_insert_guard" BEFORE INSERT ON "portal"."controller_fact" FOR EACH ROW EXECUTE FUNCTION "portal"."controller_fact_insert_guard"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "controller_fact_frozen" ON "portal"."controller_fact";--> statement-breakpoint
CREATE TRIGGER "controller_fact_frozen" BEFORE UPDATE OR DELETE ON "portal"."controller_fact" FOR EACH ROW EXECUTE FUNCTION "portal"."controller_fact_frozen"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "controller_fact_no_truncate" ON "portal"."controller_fact";--> statement-breakpoint
CREATE TRIGGER "controller_fact_no_truncate" BEFORE TRUNCATE ON "portal"."controller_fact" FOR EACH STATEMENT EXECUTE FUNCTION "portal"."controller_fact_frozen"();--> statement-breakpoint
-- An approval is written live, never for a request already PROMOTED; once written, its
-- only change is `live` to `ended`, and it is never deleted.
CREATE OR REPLACE FUNCTION "portal"."move_approval_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		IF NEW.state <> 'live' THEN
			RAISE EXCEPTION 'an approval is written live' USING ERRCODE = 'check_violation';
		END IF;
		IF EXISTS (SELECT 1 FROM portal.controller_fact f WHERE f.request_id = NEW.request_id AND f.kind = 'promoted') THEN
			RAISE EXCEPTION 'the request is already PROMOTED' USING ERRCODE = 'check_violation';
		END IF;
		-- The approval names the demo the tenant came from, and no other.
		IF (SELECT g.demo_id FROM portal.tenant_register g WHERE g.tenant_id = NEW.tenant_id) IS NULL THEN
			RAISE EXCEPTION 'the tenant came from no single live demo' USING ERRCODE = 'check_violation';
		END IF;
		IF NEW.demo_id IS DISTINCT FROM (SELECT g.demo_id FROM portal.tenant_register g WHERE g.tenant_id = NEW.tenant_id) THEN
			RAISE EXCEPTION 'the demo is not the one this tenant came from' USING ERRCODE = 'check_violation';
		END IF;
		RETURN NEW;
	END IF;
	IF TG_OP = 'UPDATE' AND OLD.state = 'live' AND NEW.state = 'ended' AND (to_jsonb(NEW) - 'state') = (to_jsonb(OLD) - 'state') THEN
		RETURN NEW;
	END IF;
	RAISE EXCEPTION 'an approval is final once written' USING ERRCODE = 'check_violation';
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "move_approval_guard" ON "portal"."move_approval";--> statement-breakpoint
CREATE TRIGGER "move_approval_guard" BEFORE INSERT OR UPDATE OR DELETE ON "portal"."move_approval" FOR EACH ROW EXECUTE FUNCTION "portal"."move_approval_guard"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "move_approval_no_truncate" ON "portal"."move_approval";--> statement-breakpoint
CREATE TRIGGER "move_approval_no_truncate" BEFORE TRUNCATE ON "portal"."move_approval" FOR EACH STATEMENT EXECUTE FUNCTION "portal"."move_approval_guard"();--> statement-breakpoint
-- The register names a promotion once, and only one the tenant was approved for.
CREATE OR REPLACE FUNCTION "portal"."tenant_register_promotion_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.promotion_id IS DISTINCT FROM OLD.promotion_id THEN
		IF OLD.promotion_id IS NOT NULL OR NOT EXISTS (
			SELECT 1 FROM portal.move_approval a WHERE a.request_id = NEW.promotion_id AND a.tenant_id = NEW.tenant_id
		) THEN
			RAISE EXCEPTION 'the promotion is set once, for an approved request of this tenant' USING ERRCODE = 'check_violation';
		END IF;
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "tenant_register_promotion_guard" ON "portal"."tenant_register";--> statement-breakpoint
CREATE TRIGGER "tenant_register_promotion_guard" BEFORE UPDATE OF "promotion_id" ON "portal"."tenant_register" FOR EACH ROW EXECUTE FUNCTION "portal"."tenant_register_promotion_guard"();--> statement-breakpoint
ALTER TABLE "portal"."move_approval" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS "tenant_isolation" ON "portal"."move_approval";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."move_approval" AS PERMISSIVE FOR ALL TO portal_tenant USING ("tenant_id" = public.bound_tenant()) WITH CHECK ("tenant_id" = public.bound_tenant());--> statement-breakpoint
DROP POLICY IF EXISTS "controller_read" ON "portal"."move_approval";--> statement-breakpoint
CREATE POLICY "controller_read" ON "portal"."move_approval" AS PERMISSIVE FOR SELECT TO portal_controller USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "provisioner_read" ON "portal"."move_approval";--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."move_approval" AS PERMISSIVE FOR SELECT TO portal_provisioner USING (true);--> statement-breakpoint
-- The customer's login (portal_tenant) holds nothing on either table.
-- Owner login (the portal service): writes an approval, ends it, reads the marks to say why.
GRANT INSERT ("approval_id", "request_id", "tenant_id", "demo_id", "consent_id", "consent_recorded_at", "consent_wording_version", "approved_at", "expires_at", "signature", "state") ON "portal"."move_approval" TO portal_owner;--> statement-breakpoint
GRANT SELECT ("approval_id", "request_id", "tenant_id", "state") ON "portal"."move_approval" TO portal_owner;--> statement-breakpoint
GRANT UPDATE ("state") ON "portal"."move_approval" TO portal_owner;--> statement-breakpoint
GRANT SELECT ("kind", "request_id", "approval_id", "step", "reason") ON "portal"."controller_fact" TO portal_owner;--> statement-breakpoint
GRANT UPDATE ("promotion_id") ON "portal"."tenant_register" TO portal_owner;--> statement-breakpoint
-- 0031 (main) granted this column to the provisioner; the owner login now writes it alone.
REVOKE UPDATE ("promotion_id") ON "portal"."tenant_register" FROM portal_provisioner;--> statement-breakpoint
-- Controller: reads the approved facts, the demo it names and its own marks; writes marks by column.
GRANT SELECT ("approval_id", "request_id", "demo_id", "consent_id", "consent_recorded_at", "consent_wording_version", "approved_at", "expires_at", "signature", "state") ON "portal"."move_approval" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("kind", "request_id", "approval_id") ON "portal"."controller_fact" TO portal_controller;--> statement-breakpoint
GRANT INSERT ("kind", "request_id", "approval_id", "step", "reason", "hostname") ON "portal"."controller_fact" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("promotion_id", "demo_id") ON "portal"."tenant_register" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("demo_id", "slot") ON "portal"."demo_slot_binding" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("demo_id", "label") ON "portal"."hostname_register" TO portal_controller;--> statement-breakpoint
-- Lifecycle worker: which demo a PROMOTED request names, and which names live sites use.
GRANT SELECT ("request_id", "demo_id") ON "portal"."move_approval" TO portal_provisioner;--> statement-breakpoint
GRANT SELECT ("fact_id", "kind", "request_id", "hostname", "recorded_at") ON "portal"."controller_fact" TO portal_provisioner;

-- The provisioning API's read-only role: the same SELECTs and read policies as portal_controller,
-- and no write. The API login is a member of this role instead of portal_controller.
GRANT USAGE ON SCHEMA "portal" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("promotion_id", "demo_id") ON "portal"."tenant_register" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("tenant_id", "kind", "tier", "limit_storage_mb", "limit_monthly_mail", "limit_memory_mb", "mail_domain", "mail_dkim_selector", "ring", "host", "slot", "tenant_name", "app_host_port", "app_host_uid", "state_folder", "media_folder", "media_bucket", "image_digest", "mail_enabled", "backups_enabled", "media_mode") ON "portal"."tenant_register" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ON "portal"."approval" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("fqdn", "tenant_id") ON "portal"."connected_domain" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("demo_id", "label") ON "portal"."hostname_register" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("demo_id", "slot") ON "portal"."demo_slot_binding" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("kind", "request_id", "approval_id") ON "portal"."controller_fact" TO portal_provisioning_api;--> statement-breakpoint
GRANT SELECT ("approval_id", "request_id", "demo_id", "consent_id", "consent_recorded_at", "consent_wording_version", "approved_at", "expires_at", "signature", "state") ON "portal"."move_approval" TO portal_provisioning_api;--> statement-breakpoint
DROP POLICY IF EXISTS "provisioning_api_read" ON "portal"."tenant_register";--> statement-breakpoint
CREATE POLICY "provisioning_api_read" ON "portal"."tenant_register" AS PERMISSIVE FOR SELECT TO portal_provisioning_api USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "provisioning_api_read" ON "portal"."connected_domain";--> statement-breakpoint
CREATE POLICY "provisioning_api_read" ON "portal"."connected_domain" AS PERMISSIVE FOR SELECT TO portal_provisioning_api USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "provisioning_api_read" ON "portal"."approval";--> statement-breakpoint
CREATE POLICY "provisioning_api_read" ON "portal"."approval" AS PERMISSIVE FOR SELECT TO portal_provisioning_api USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "provisioning_api_read" ON "portal"."move_approval";--> statement-breakpoint
CREATE POLICY "provisioning_api_read" ON "portal"."move_approval" AS PERMISSIVE FOR SELECT TO portal_provisioning_api USING (true);
