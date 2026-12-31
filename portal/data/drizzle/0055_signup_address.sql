-- The verified address of a sign-up, kept so that the owner's one approval can give the new site
-- its owner. A sign-up from a trial has its address on the trial; one with no trial had none
-- anywhere. It is read by the owner role alone, written only by the function below, and goes when
-- the sign-up is freed (the cascade) or the tenant is erased (erase_tenant_history, below).
CREATE TABLE "portal"."signup_address" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	CONSTRAINT "signup_address_shape" CHECK ("portal"."signup_address"."address" = lower("portal"."signup_address"."address") AND char_length("portal"."signup_address"."address") <= 254 AND "portal"."signup_address"."address" ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$')
);
--> statement-breakpoint
ALTER TABLE "portal"."signup_address" ADD CONSTRAINT "signup_address_tenant_id_tenant_register_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "portal"."tenant_register"("tenant_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON TABLE "portal"."signup_address" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "portal"."signup_address" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal"."signup_address" AS PERMISSIVE FOR ALL TO portal_tenant USING ("portal"."signup_address"."tenant_id" = public.bound_tenant()) WITH CHECK ("portal"."signup_address"."tenant_id" = public.bound_tenant());
--> statement-breakpoint
CREATE POLICY "owner_read" ON "portal"."signup_address" AS PERMISSIVE FOR SELECT TO portal_owner USING (true);
--> statement-breakpoint
-- The sign-up with its address. Additive: the release in service calls the four-argument form,
-- which is unchanged and stays. That one decides every rule; this adds the address to the row it
-- made or, on a repeat of the same sign-up, to a row that has none yet.
CREATE FUNCTION portal.accept_signup(p_subject text, p_name text, p_publication_name text, p_tagline text, p_address text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_outcome text;
BEGIN
  v_outcome := portal.accept_signup(p_subject, p_name, p_publication_name, p_tagline);
  INSERT INTO portal.signup_address (tenant_id, address)
  SELECT r.tenant_id, p_address FROM portal.tenant_register AS r WHERE r.tenant_name = p_name
  ON CONFLICT (tenant_id) DO NOTHING;
  RETURN v_outcome;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.accept_signup(text, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
-- Tenant erasure also removes the address. This replaces migration 0036's function whole, with
-- the same guard and the same steps, and adds that one.
CREATE OR REPLACE FUNCTION portal.erase_tenant_history(p_tenant_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  touched integer;
  v_account uuid;
BEGIN
  -- Only a tenant whose erasure has reached key_destroyed may be erased: the
  -- owner role cannot use this to rewrite any other tenant's history.
  IF NOT EXISTS (
    SELECT 1 FROM portal.tenant_erasure_request AS r
     WHERE r.tenant_id = p_tenant_id AND r.status = 'key_destroyed'
  ) THEN
    RAISE EXCEPTION 'the tenant''s erasure has not reached key_destroyed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE portal.tenant_history AS h
     SET old_value = CASE WHEN h.field IN ('mail_domain', 'host') THEN NULL ELSE h.old_value END,
         new_value = CASE WHEN h.field IN ('mail_domain', 'host') THEN NULL ELSE h.new_value END,
         changed_by = NULL,
         values_erased = h.values_erased OR h.field IN ('mail_domain', 'host')
   WHERE h.tenant_id = p_tenant_id
     AND (h.changed_by IS NOT NULL OR h.field IN ('mail_domain', 'host'));
  GET DIAGNOSTICS touched = ROW_COUNT;

  DELETE FROM portal.signup_address AS s WHERE s.tenant_id = p_tenant_id;
  UPDATE portal.tenant_register AS t
     SET publication_name = NULL, tagline = NULL
   WHERE t.tenant_id = p_tenant_id
     AND (t.publication_name IS NOT NULL OR t.tagline IS NOT NULL);
  UPDATE portal.tenant_register AS t
     SET zitadel_org_id = 'erased:' || t.tenant_id::text
   WHERE t.tenant_id = p_tenant_id AND left(t.zitadel_org_id, 8) = 'pending:';
  SELECT t.account_id INTO v_account FROM portal.tenant_register AS t WHERE t.tenant_id = p_tenant_id;
  IF v_account IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM portal.tenant_register AS o
     WHERE o.account_id = v_account AND o.tenant_id <> p_tenant_id
       AND NOT EXISTS (
         SELECT 1 FROM portal.tenant_erasure_request AS e
          WHERE e.tenant_id = o.tenant_id AND e.status = 'key_destroyed'
       )
  ) THEN
    UPDATE portal.account AS a
       SET signup_key = NULL,
           identity_org_id = CASE WHEN left(a.identity_org_id, 8) = 'pending:'
                                  THEN 'erased:' || a.account_id::text ELSE a.identity_org_id END
     WHERE a.account_id = v_account;
  END IF;
  RETURN touched;
END
$$;
