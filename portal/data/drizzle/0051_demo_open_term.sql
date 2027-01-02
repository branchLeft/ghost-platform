-- A trial the owner has given no end date. The owner's admin screen adds one row per trial,
-- and the reaper then leaves that trial until the owner stops it. Only the owner's login may
-- add here, and the provisioner may read. A row is never edited, and is erased with the
-- trial's request (cascade), so the record's erasure needs no change.
CREATE TABLE "portal"."demo_open_term" (
	"demo_id" uuid PRIMARY KEY NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "portal"."demo_open_term" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."demo_open_term" ADD CONSTRAINT "demo_open_term_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "open_term_insert" ON "portal"."demo_open_term" AS PERMISSIVE FOR INSERT TO "portal_owner" WITH CHECK (EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = "portal"."demo_open_term"."demo_id"));--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."demo_open_term" AS PERMISSIVE FOR SELECT TO "portal_provisioner" USING (true);
