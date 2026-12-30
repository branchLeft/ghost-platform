-- A trial term may be longer than seven days: the alpha term is set in code (LEASE_DAYS).
-- The check keeps the floor of seven days and drops the exact match. Rows already written
-- are exactly seven days long, so they still pass.
ALTER TABLE "portal"."demo_state_event" DROP CONSTRAINT "demo_state_event_term_set";--> statement-breakpoint
ALTER TABLE "portal"."demo_state_event" ADD CONSTRAINT "demo_state_event_term_set" CHECK ("portal"."demo_state_event"."to_state" <> 'PROVISIONING' OR ("portal"."demo_state_event"."lease_issued_at" = "portal"."demo_state_event"."recorded_at" AND "portal"."demo_state_event"."lease_ends_at" >= "portal"."demo_state_event"."lease_issued_at" + make_interval(hours => 168)));
