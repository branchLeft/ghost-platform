-- The owner's record that a sealed item was dealt with (page 46). Additive: one new
-- table and its column grant, so the release in service keeps working through this
-- migration. No rows exist before it.
--
-- 1. portal.safety_report: one row per site and item. The unique constraint decides
--    a second row for the same site and item. The shape checks hold the site's slug
--    (the tenant name's own pattern), a positive item number, the closed outcome list,
--    and a report time no later than the write. No hash, digest, reporting body name
--    or free text is held.
-- 2. The owner role inserts four columns. Nothing reads, updates or deletes the table
--    through any role granted here.
CREATE TABLE "portal"."safety_report" (
	"report_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_slug" text NOT NULL,
	"item_number" integer NOT NULL,
	"outcome" text NOT NULL,
	"report_made_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"recorded_by_login" text DEFAULT session_user NOT NULL,
	CONSTRAINT "safety_report_site_item_unique" UNIQUE("site_slug","item_number"),
	CONSTRAINT "safety_report_site_slug_shape" CHECK ("portal"."safety_report"."site_slug" ~ '^[a-z][a-z0-9-]{1,24}[a-z0-9]$'),
	CONSTRAINT "safety_report_item_number_positive" CHECK ("portal"."safety_report"."item_number" > 0),
	CONSTRAINT "safety_report_outcome_known" CHECK ("portal"."safety_report"."outcome" IN ('reported', 'test')),
	CONSTRAINT "safety_report_made_not_future" CHECK ("portal"."safety_report"."report_made_at" <= "portal"."safety_report"."recorded_at")
);--> statement-breakpoint
GRANT INSERT ("site_slug", "item_number", "outcome", "report_made_at") ON "portal"."safety_report" TO portal_owner;
