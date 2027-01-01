-- The ended-trial sweep's claim record: one row per demo and end date. The sweep inserts it
-- before it sends the "your trial has ended" mail and deletes it when the send fails, so the mail
-- is sent at most once per end date. Only the provisioner role (the lifecycle worker) reads or writes it.
CREATE TABLE "portal"."demo_ended_mail" (
	"demo_id" uuid NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "demo_ended_mail_demo_id_ends_at_pk" PRIMARY KEY("demo_id","ends_at")
);--> statement-breakpoint
ALTER TABLE "portal"."demo_ended_mail" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."demo_ended_mail" ADD CONSTRAINT "demo_ended_mail_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."demo_ended_mail" AS PERMISSIVE FOR SELECT TO "portal_provisioner" USING (true);--> statement-breakpoint
CREATE POLICY "provisioner_insert" ON "portal"."demo_ended_mail" AS PERMISSIVE FOR INSERT TO "portal_provisioner" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "provisioner_delete" ON "portal"."demo_ended_mail" AS PERMISSIVE FOR DELETE TO "portal_provisioner" USING (true);--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "portal"."demo_ended_mail" TO portal_provisioner;
