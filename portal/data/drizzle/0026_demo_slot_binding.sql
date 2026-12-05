CREATE TABLE "portal"."demo_slot_binding" (
	"demo_id" uuid PRIMARY KEY NOT NULL,
	"slot" integer NOT NULL,
	"bound_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "demo_slot_binding_slot_range" CHECK ("portal"."demo_slot_binding"."slot" BETWEEN 0 AND 5)
);
--> statement-breakpoint
ALTER TABLE "portal"."demo_slot_binding" ADD CONSTRAINT "demo_slot_binding_demo_id_demo_request_demo_id_fk" FOREIGN KEY ("demo_id") REFERENCES "portal"."demo_request"("demo_id") ON DELETE no action ON UPDATE no action;