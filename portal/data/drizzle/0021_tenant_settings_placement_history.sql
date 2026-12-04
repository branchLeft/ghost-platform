CREATE TABLE "portal"."tenant_history" (
	"history_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"field" text NOT NULL,
	"old_value" text,
	"new_value" text,
	"changed_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"changed_by" text,
	"changed_by_login" text NOT NULL,
	CONSTRAINT "tenant_history_field_known" CHECK ("portal"."tenant_history"."field" IN ('tier', 'limit_storage_mb', 'limit_monthly_mail', 'limit_memory_mb', 'mail_domain', 'mail_dkim_selector', 'federation_enabled', 'ring', 'host', 'slot')),
	CONSTRAINT "tenant_history_changed_by_length" CHECK (length("portal"."tenant_history"."changed_by") BETWEEN 1 AND 200),
	CONSTRAINT "tenant_history_value_changed" CHECK ("portal"."tenant_history"."old_value" IS DISTINCT FROM "portal"."tenant_history"."new_value")
);
--> statement-breakpoint
ALTER TABLE "portal"."tenant_history" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "tier" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "limit_storage_mb" integer;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "limit_monthly_mail" integer;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "limit_memory_mb" integer;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "mail_domain" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "mail_dkim_selector" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "ring" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "host" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "slot" integer;--> statement-breakpoint
ALTER TABLE "portal"."tenant_history" ADD CONSTRAINT "tenant_history_tenant_id_tenant_register_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "portal"."tenant_register"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tenant_history_tenant_time" ON "portal"."tenant_history" USING btree ("tenant_id","changed_at");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_host_slot_unique" UNIQUE("host","slot");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_tier_known" CHECK ("portal"."tenant_register"."tier" IN ('ESSENTIAL', 'PROFESSIONAL'));--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_tier_not_demo" CHECK (NOT ("portal"."tenant_register"."tier" IS NOT NULL AND "portal"."tenant_register"."kind" = 'DEMO'));--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_limit_storage_positive" CHECK ("portal"."tenant_register"."limit_storage_mb" > 0);--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_limit_mail_not_negative" CHECK ("portal"."tenant_register"."limit_monthly_mail" >= 0);--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_limit_memory_positive" CHECK ("portal"."tenant_register"."limit_memory_mb" > 0);--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_mail_identity_shape" CHECK (("portal"."tenant_register"."mail_domain" IS NULL) = ("portal"."tenant_register"."mail_dkim_selector" IS NULL) AND "portal"."tenant_register"."mail_domain" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$' AND "portal"."tenant_register"."mail_dkim_selector" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$');--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_ring_known" CHECK ("portal"."tenant_register"."ring" IN ('slot-0', 'demos', 'entry', 'professional'));--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_placement_shape" CHECK (("portal"."tenant_register"."host" IS NULL) = ("portal"."tenant_register"."slot" IS NULL) AND "portal"."tenant_register"."host" ~ '^[a-z][a-z0-9-]{0,61}[a-z0-9]$' AND "portal"."tenant_register"."slot" >= 0);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."tenant_history" AS PERMISSIVE FOR ALL TO "portal_tenant" USING ("portal"."tenant_history"."tenant_id" = public.bound_tenant()) WITH CHECK ("portal"."tenant_history"."tenant_id" = public.bound_tenant());