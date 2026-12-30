-- The identity organisation is unique on the account (0019), not on each tenant
-- row. Many tenant rows may now share one account, so the register's own
-- uniqueness on the organisation goes. The account's uniqueness stays.
ALTER TABLE "portal"."tenant_register" DROP CONSTRAINT "tenant_register_zitadel_org_id_unique";--> statement-breakpoint
-- The account that the bound organisation names. It runs as its owner: the
-- account's own policy reads the register, so a register policy that read the
-- account as the tenant role would recurse without end.
CREATE FUNCTION "portal"."organisation_account_id"() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.account_id FROM portal.account AS a
   WHERE a.identity_org_id = public.bound_organisation()
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."organisation_account_id"() FROM PUBLIC;--> statement-breakpoint
DROP POLICY "organisation_lookup" ON "portal"."tenant_register";--> statement-breakpoint
CREATE POLICY "organisation_lookup" ON "portal"."tenant_register" AS PERMISSIVE FOR SELECT TO "portal_tenant" USING ("portal"."tenant_register"."account_id" = portal.organisation_account_id());
