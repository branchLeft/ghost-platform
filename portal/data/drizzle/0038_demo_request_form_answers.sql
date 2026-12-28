ALTER TABLE "portal"."demo_request" ALTER COLUMN "consent_wording" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "portal"."demo_request" ADD COLUMN "outlet_type_other" text;--> statement-breakpoint
ALTER TABLE "portal"."demo_request" ADD CONSTRAINT "demo_request_outlet_type_other_length" CHECK ("portal"."demo_request"."outlet_type_other" IS NULL OR char_length("portal"."demo_request"."outlet_type_other") BETWEEN 1 AND 100);--> statement-breakpoint
-- Every row until now holds the wording whether or not the person agreed: the form had no box to tick.
UPDATE "portal"."demo_request" SET "consent_wording" = NULL;
