-- The owner's safety reports (branchLeft/workspace#5834): one row per sealed item the owner records as dealt with,
-- per site. Additive: one new table, its index, its policy, its column grant and its append-only guard. No
-- existing table is touched.
--
-- A second report of the same site and item is a second row; nothing is unique, and nothing is updated or removed.
-- The table holds no hash, no digest, no name of a reporting body and no free text.
CREATE TABLE IF NOT EXISTS "portal"."safety_report" (
	"safety_report_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_label" text NOT NULL,
	"item_number" integer NOT NULL,
	"outcome" text NOT NULL,
	"report_made_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"recorded_by_login" text DEFAULT session_user NOT NULL,
	CONSTRAINT "safety_report_site_label_known" CHECK (length("portal"."safety_report"."site_label") > 0),
	CONSTRAINT "safety_report_item_number_positive" CHECK ("portal"."safety_report"."item_number" > 0),
	CONSTRAINT "safety_report_outcome_known" CHECK ("portal"."safety_report"."outcome" IN ('reported', 'test')),
	CONSTRAINT "safety_report_made_not_future" CHECK ("portal"."safety_report"."report_made_at" <= "portal"."safety_report"."recorded_at")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "safety_report_site_item" ON "portal"."safety_report" USING btree ("site_label","item_number");--> statement-breakpoint
ALTER TABLE "portal"."safety_report" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "owner_insert" ON "portal"."safety_report" AS PERMISSIVE FOR INSERT TO "portal_owner" WITH CHECK (true);--> statement-breakpoint
GRANT INSERT ("site_label", "item_number", "outcome", "report_made_at") ON "portal"."safety_report" TO portal_owner;--> statement-breakpoint
-- Append-only for every login, the table's owner included: a row is written once and never changed or taken back.
CREATE OR REPLACE FUNCTION "portal"."refuse_safety_report_change"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	RAISE EXCEPTION 'portal.safety_report is append-only: % is refused', TG_OP
		USING ERRCODE = 'check_violation';
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."refuse_safety_report_change"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "safety_report_append_only" BEFORE UPDATE OR DELETE ON "portal"."safety_report"
FOR EACH ROW EXECUTE FUNCTION "portal"."refuse_safety_report_change"();--> statement-breakpoint
CREATE TRIGGER "safety_report_no_truncate" BEFORE TRUNCATE ON "portal"."safety_report"
FOR EACH STATEMENT EXECUTE FUNCTION "portal"."refuse_safety_report_change"();
