-- The identity organisation is unique on the account (0019), not on each tenant
-- row. Many tenant rows may now share one account, so the register's own
-- uniqueness on the organisation goes. The account's uniqueness stays.
ALTER TABLE "portal"."tenant_register" DROP CONSTRAINT "tenant_register_zitadel_org_id_unique";--> statement-breakpoint
-- An organisation reads the account it names, and through it every tenant of
-- that account. The account row is readable to an organisation only for its own
-- identity organisation; the tenant's own account policy is unchanged.
CREATE POLICY "organisation_account" ON "portal"."account" AS PERMISSIVE FOR SELECT TO "portal_tenant" USING ("portal"."account"."identity_org_id" = public.bound_organisation());--> statement-breakpoint
DROP POLICY "organisation_lookup" ON "portal"."tenant_register";--> statement-breakpoint
CREATE POLICY "organisation_lookup" ON "portal"."tenant_register" AS PERMISSIVE FOR SELECT TO "portal_tenant" USING ("portal"."tenant_register"."account_id" = (SELECT "portal"."account"."account_id" FROM "portal"."account" WHERE "portal"."account"."identity_org_id" = public.bound_organisation()));
