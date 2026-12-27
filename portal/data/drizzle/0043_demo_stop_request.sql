-- The owner's stop, on record. The owner's admin screen writes one row per trial the owner
-- asks to stop; the stop worker in services/broker carries each one out: it resets the trial's
-- slot, retires its address and records KILLED. Only the owner's login may write here, and the
-- provisioner may read. A row is never edited. Its number is set by the lead before the push.
CREATE TABLE "portal"."demo_stop_request" (
	"demo_id" uuid PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "portal"."demo_stop_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."demo_stop_request" ADD CONSTRAINT "demo_stop_request_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "stop_insert" ON "portal"."demo_stop_request" AS PERMISSIVE FOR INSERT TO "portal_owner" WITH CHECK (EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = "portal"."demo_stop_request"."demo_id"));--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."demo_stop_request" AS PERMISSIVE FOR SELECT TO "portal_provisioner" USING (true);