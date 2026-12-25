-- The name and the confirmed address the sign-in gave the person who accepted a document. Two nullable
-- columns, additive: a row written before this migration holds null in both, and the
-- page says so. The tenant's account needs no new grant: its INSERT and SELECT are on
-- the whole table, and it has no UPDATE, so an acceptance's values cannot change after
-- it is written.
ALTER TABLE "portal"."document_acceptance" ADD COLUMN "accepted_name" text;--> statement-breakpoint
ALTER TABLE "portal"."document_acceptance" ADD COLUMN "accepted_address" text;--> statement-breakpoint
ALTER TABLE "portal"."document_acceptance" ADD CONSTRAINT "document_acceptance_accepted_name_shape" CHECK ("portal"."document_acceptance"."accepted_name" IS NULL OR (char_length("portal"."document_acceptance"."accepted_name") BETWEEN 1 AND 200 AND "portal"."document_acceptance"."accepted_name" !~ '[[:cntrl:]]'));--> statement-breakpoint
ALTER TABLE "portal"."document_acceptance" ADD CONSTRAINT "document_acceptance_accepted_address_shape" CHECK ("portal"."document_acceptance"."accepted_address" IS NULL OR (char_length("portal"."document_acceptance"."accepted_address") BETWEEN 1 AND 200 AND "portal"."document_acceptance"."accepted_address" !~ '[[:cntrl:]]'));
