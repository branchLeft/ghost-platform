-- Whether a trial may send transactional mail to a real address. Every existing trial is
-- trusted, the owner's default (30 Dec: "By default, our trials are trusted"). An untrusted
-- trial's mail is refused before anything is sent, and the refusal is shown to the trial's site
-- and the client portal. The column is added with a default, so no row is rewritten.
ALTER TABLE "portal"."demo_request" ADD COLUMN "mail_trust" text DEFAULT 'trusted' NOT NULL;--> statement-breakpoint
ALTER TABLE "portal"."demo_request" ADD CONSTRAINT "demo_request_mail_trust" CHECK ("mail_trust" IN ('trusted', 'untrusted'));--> statement-breakpoint
GRANT SELECT ("mail_trust") ON "portal"."demo_request" TO portal_prospect;
