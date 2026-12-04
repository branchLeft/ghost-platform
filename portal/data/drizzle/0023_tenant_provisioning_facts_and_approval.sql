CREATE TABLE "portal"."approval" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"scopes" text[] NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"recorded_by_login" text DEFAULT session_user NOT NULL,
	CONSTRAINT "approval_scopes_shape" CHECK (cardinality("portal"."approval"."scopes") BETWEEN 1 AND 3 AND "portal"."approval"."scopes" <@ ARRAY['setup', 'web-address', 'first-deploy', 'departure']::text[] AND NOT ("portal"."approval"."scopes" @> ARRAY['departure']::text[] AND cardinality("portal"."approval"."scopes") > 1))
);
--> statement-breakpoint
ALTER TABLE "portal"."approval" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "portal"."tenant_history" DROP CONSTRAINT "tenant_history_field_known";--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "app_host_port" integer;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "app_host_uid" integer;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "state_folder" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "media_folder" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "media_bucket" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "image_digest" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "mail_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "backups_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "media_mode" text DEFAULT 'gateway' NOT NULL;--> statement-breakpoint
ALTER TABLE "portal"."approval" ADD CONSTRAINT "approval_tenant_id_tenant_register_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "portal"."tenant_register"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_tenant_time" ON "portal"."approval" USING btree ("tenant_id","approved_at");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_state_folder_unique" UNIQUE("state_folder");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_media_folder_unique" UNIQUE("media_folder");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_host_port_unique" UNIQUE("host","app_host_port");--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_host_uid_unique" UNIQUE("host","app_host_uid");--> statement-breakpoint
ALTER TABLE "portal"."tenant_history" ADD CONSTRAINT "tenant_history_field_known" CHECK ("portal"."tenant_history"."field" IN ('tier', 'limit_storage_mb', 'limit_monthly_mail', 'limit_memory_mb', 'mail_domain', 'mail_dkim_selector', 'federation_enabled', 'ring', 'host', 'slot', 'app_host_port', 'app_host_uid', 'state_folder', 'media_folder', 'media_bucket', 'image_digest', 'mail_enabled', 'backups_enabled', 'media_mode'));--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_app_host_port_range" CHECK ("portal"."tenant_register"."app_host_port" BETWEEN 1024 AND 65535);--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_app_host_uid_range" CHECK ("portal"."tenant_register"."app_host_uid" BETWEEN 1000 AND 2147483647);--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_state_folder_shape" CHECK ("portal"."tenant_register"."state_folder" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_media_folder_shape" CHECK ("portal"."tenant_register"."media_folder" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_media_bucket_shape" CHECK ("portal"."tenant_register"."media_bucket" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_image_digest_shape" CHECK ("portal"."tenant_register"."image_digest" ~ '^sha256:[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_media_mode_known" CHECK ("portal"."tenant_register"."media_mode" IN ('gateway', 's3'));--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_state_folder_not_derived" CHECK (lower("portal"."tenant_register"."state_folder") <> lower("portal"."tenant_register"."tenant_id"::text) AND lower("portal"."tenant_register"."state_folder") <> lower("portal"."tenant_register"."media_folder"));--> statement-breakpoint
CREATE POLICY "controller_read" ON "portal"."connected_domain" AS PERMISSIVE FOR SELECT TO "portal_controller" USING (true);--> statement-breakpoint
CREATE POLICY "controller_read" ON "portal"."tenant_register" AS PERMISSIVE FOR SELECT TO "portal_controller" USING (true);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."approval" AS PERMISSIVE FOR ALL TO "portal_tenant" USING ("portal"."approval"."tenant_id" = public.bound_tenant()) WITH CHECK ("portal"."approval"."tenant_id" = public.bound_tenant());--> statement-breakpoint
CREATE POLICY "controller_read" ON "portal"."approval" AS PERMISSIVE FOR SELECT TO "portal_controller" USING (true);