-- The facts between the portal and the provisioning controller, in the portal
-- database. Additive: new tables, one new nullable column and column grants, so
-- the release in service keeps working through this migration and after it. No
-- rows exist before it, so nothing is backfilled, and nothing the running release
-- reads or writes changes.
--
-- 1. portal.move_approval: one row per owner approval of a demo's move. The portal
--    service (the owner login) writes it when the owner approves, when a customer
--    asks again (consent) and when an approval ends. The controller reads it.
-- 2. portal.controller_fact: the controller's marks, append-only. A terminal mark
--    (PROMOTED, or failed with a step and a reason word) names its approval, which
--    must be live for that request; one terminal mark per request, so a failed mark
--    after PROMOTED is refused by the table. Name facts (published or withdrawn) say
--    which host names a live site uses. The latest name fact wins.
-- 3. portal.tenant_register.promotion_id: the promotion a tenant came from, null
--    for every tenant that did not come from one. Nothing reads it until the
--    promotion switch is on.
-- 4. The controller's one demo lookup: which slot a demo is bound to, by two
--    columns of the binding table only (bound_at stays unreadable to it).
CREATE TABLE "portal"."move_approval" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"demo_name" text NOT NULL,
	"state" text NOT NULL,
	"consent_recorded_at" timestamp with time zone,
	"approved_at" timestamp with time zone NOT NULL,
	"signature" text,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "move_approval_tenant_id_tenant_register_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "portal"."tenant_register"("tenant_id"),
	CONSTRAINT "move_approval_state_known" CHECK ("portal"."move_approval"."state" IN ('live', 'ended')),
	CONSTRAINT "move_approval_demo_name_shape" CHECK (length("portal"."move_approval"."demo_name") BETWEEN 1 AND 100),
	-- Whole seconds: the signed expiry is approved_at plus 24 hours, computed from this value.
	CONSTRAINT "move_approval_approved_whole_seconds" CHECK ("portal"."move_approval"."approved_at" = date_trunc('second', "portal"."move_approval"."approved_at")),
	-- The approval's signature (SSHSIG text, public); null only where signing is off.
	CONSTRAINT "move_approval_signature_shape" CHECK ("portal"."move_approval"."signature" IS NULL OR length("portal"."move_approval"."signature") BETWEEN 1 AND 4096)
);--> statement-breakpoint
CREATE UNIQUE INDEX "move_approval_one_live" ON "portal"."move_approval" ("request_id") WHERE "state" = 'live';--> statement-breakpoint
CREATE TABLE "portal"."controller_fact" (
	"fact_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"request_id" uuid,
	"approval_id" uuid,
	"step" text,
	"reason" text,
	"hostname" text,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "controller_fact_kind_known" CHECK ("portal"."controller_fact"."kind" IN ('promoted', 'failed', 'name_published', 'name_withdrawn')),
	CONSTRAINT "controller_fact_terminal_shape" CHECK (("portal"."controller_fact"."kind" IN ('promoted', 'failed')) = ("portal"."controller_fact"."request_id" IS NOT NULL AND "portal"."controller_fact"."approval_id" IS NOT NULL)),
	CONSTRAINT "controller_fact_failed_shape" CHECK (
		("portal"."controller_fact"."kind" = 'failed' AND "portal"."controller_fact"."step" ~ '^[a-z]{1,24}$' AND "portal"."controller_fact"."reason" ~ '^[a-z]{1,32}(-[a-z]{1,32})?$')
		OR ("portal"."controller_fact"."kind" <> 'failed' AND "portal"."controller_fact"."step" IS NULL AND "portal"."controller_fact"."reason" IS NULL)
	),
	CONSTRAINT "controller_fact_hostname_shape" CHECK (
		("portal"."controller_fact"."kind" IN ('name_published', 'name_withdrawn')) = ("portal"."controller_fact"."hostname" IS NOT NULL)
		AND ("portal"."controller_fact"."hostname" IS NULL OR "portal"."controller_fact"."hostname" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')
	)
);--> statement-breakpoint
-- At most one terminal mark per request: PROMOTED or failed, never both.
CREATE UNIQUE INDEX "controller_fact_one_terminal" ON "portal"."controller_fact" ("request_id") WHERE "kind" IN ('promoted', 'failed');--> statement-breakpoint
CREATE INDEX "controller_fact_hostname_recorded" ON "portal"."controller_fact" ("hostname", "recorded_at");--> statement-breakpoint
-- A terminal mark is written only against a live approval of the same request.
-- Runs as the writer (the controller), so the controller needs only the read of
-- move_approval it already holds.
CREATE FUNCTION "portal"."controller_fact_approval_live"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.approval_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM portal.move_approval a
		WHERE a.approval_id = NEW.approval_id AND a.request_id = NEW.request_id AND a.state = 'live'
	) THEN
		RAISE EXCEPTION 'the approval is not live for this request' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "controller_fact_approval_live" BEFORE INSERT ON "portal"."controller_fact" FOR EACH ROW EXECUTE FUNCTION "portal"."controller_fact_approval_live"();--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "promotion_id" uuid;--> statement-breakpoint
ALTER TABLE "portal"."move_approval" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."move_approval" AS PERMISSIVE FOR ALL TO portal_tenant USING ("tenant_id" = public.bound_tenant()) WITH CHECK ("tenant_id" = public.bound_tenant());--> statement-breakpoint
CREATE POLICY "controller_read" ON "portal"."move_approval" AS PERMISSIVE FOR SELECT TO portal_controller USING (true);--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."move_approval" AS PERMISSIVE FOR SELECT TO portal_provisioner USING (true);--> statement-breakpoint
-- Column grants on move_approval, each to the one reader or writer that uses it:
-- the owner writes an approval, reads its own to ask again, and moves its state and
-- consent; the controller reads the columns of a move (not recorded_at); the lifecycle
-- worker reads only what maps a request to its demo.
GRANT INSERT ON "portal"."move_approval" TO portal_owner;--> statement-breakpoint
GRANT SELECT ("approval_id", "request_id", "state", "consent_recorded_at") ON "portal"."move_approval" TO portal_owner;--> statement-breakpoint
GRANT UPDATE ("state", "consent_recorded_at") ON "portal"."move_approval" TO portal_owner;--> statement-breakpoint
GRANT SELECT ("approval_id", "request_id", "tenant_id", "demo_name", "state", "consent_recorded_at", "approved_at", "signature") ON "portal"."move_approval" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("request_id", "demo_name", "state") ON "portal"."move_approval" TO portal_provisioner;--> statement-breakpoint
GRANT INSERT ON "portal"."controller_fact" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("fact_id", "kind", "request_id", "hostname", "recorded_at") ON "portal"."controller_fact" TO portal_provisioner;--> statement-breakpoint
GRANT UPDATE ("promotion_id") ON "portal"."tenant_register" TO portal_provisioner;--> statement-breakpoint
GRANT SELECT ("promotion_id") ON "portal"."tenant_register" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("demo_id", "slot") ON "portal"."demo_slot_binding" TO portal_controller;
