CREATE TABLE "portal"."admin_theme" (
	"subject" text PRIMARY KEY NOT NULL,
	"theme" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "admin_theme_subject_known" CHECK (length("portal"."admin_theme"."subject") > 0),
	CONSTRAINT "admin_theme_known" CHECK ("portal"."admin_theme"."theme" IN ('light', 'dark'))
);
--> statement-breakpoint
ALTER TABLE "portal"."admin_theme" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- The owner console's admin accounts read and write their own theme. portal_owner bypasses row
-- security by attribute, so it needs no policy; no other role holds anything on the table.
-- Upsert needs INSERT, UPDATE on the columns it sets and SELECT on the conflict key.
GRANT SELECT ("subject", "theme", "set_at") ON "portal"."admin_theme" TO portal_owner;--> statement-breakpoint
GRANT INSERT ("subject", "theme", "set_at") ON "portal"."admin_theme" TO portal_owner;--> statement-breakpoint
GRANT UPDATE ("theme", "set_at") ON "portal"."admin_theme" TO portal_owner;