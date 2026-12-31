-- The trial reminder sweep's claim record: one row per demo and end date. The sweep inserts it
-- before it sends the reminder and deletes it when the send fails, so a reminder is sent at most
-- once per end date. Only the provisioner role (the lifecycle worker) reads or writes it.
CREATE TABLE "portal"."demo_reminder" (
	"demo_id" uuid NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "demo_reminder_demo_id_ends_at_pk" PRIMARY KEY("demo_id","ends_at")
);--> statement-breakpoint
ALTER TABLE "portal"."demo_reminder" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."demo_reminder" ADD CONSTRAINT "demo_reminder_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "provisioner_read" ON "portal"."demo_reminder" AS PERMISSIVE FOR SELECT TO "portal_provisioner" USING (true);--> statement-breakpoint
CREATE POLICY "provisioner_insert" ON "portal"."demo_reminder" AS PERMISSIVE FOR INSERT TO "portal_provisioner" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "provisioner_delete" ON "portal"."demo_reminder" AS PERMISSIVE FOR DELETE TO "portal_provisioner" USING (true);--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "portal"."demo_reminder" TO portal_provisioner;--> statement-breakpoint
-- The reminder sweep's candidate read tests move_approval.state (0032 grants the provisioner request_id and demo_id only).
GRANT SELECT ("state") ON "portal"."move_approval" TO portal_provisioner;
