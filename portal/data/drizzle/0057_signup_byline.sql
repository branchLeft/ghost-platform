-- The customer's byline: the name on their posts before they change it, given at sign-up with
-- the publication's own words. One new nullable column on the register and its check (the same
-- one-line rule as the words, at 100 characters). Additive: the release in service calls the
-- four-argument form, which is unchanged and stays. Erasure empties the byline with the other words.
ALTER TABLE "portal"."tenant_register" ADD COLUMN "byline" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_byline_shape" CHECK (char_length("portal"."tenant_register"."byline") <= 100 AND "portal"."tenant_register"."byline" ~ '^(?![-\s])[^\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$');--> statement-breakpoint
-- The sign-up with the customer's words, byline and, when one was verified, address. As the
-- four-argument form does, it makes the record through that form, which holds every rule about the
-- subject and the site name, then adds the byline to the row it made and the address to the row, in
-- the same transaction, so a refused word leaves no sign-up. The address is optional (NULL: none was
-- verified); a repeat of the same sign-up adds an address to a row that has none, as in
-- 0055_signup_address. Runs with its owner's rights, and names every object by schema.
CREATE FUNCTION portal.accept_signup(p_subject text, p_name text, p_publication_name text, p_tagline text, p_address text, p_byline text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_outcome text;
BEGIN
  v_outcome := portal.accept_signup(p_subject, p_name, p_publication_name, p_tagline);
  IF v_outcome = 'created' THEN
    UPDATE portal.tenant_register AS r
       SET byline = p_byline
     WHERE r.tenant_name = p_name;
  END IF;
  IF p_address IS NOT NULL THEN
    INSERT INTO portal.signup_address (tenant_id, address)
    SELECT r.tenant_id, p_address FROM portal.tenant_register AS r WHERE r.tenant_name = p_name
    ON CONFLICT (tenant_id) DO NOTHING;
  END IF;
  RETURN v_outcome;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.accept_signup(text, text, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
-- Tenant erasure also removes the address and empties the byline with the words. This replaces the
-- function in 0055_signup_address whole, with the same guard and the same steps, and adds those.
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
     SET publication_name = NULL, tagline = NULL, byline = NULL
   WHERE t.tenant_id = p_tenant_id
     AND (t.publication_name IS NOT NULL OR t.tagline IS NOT NULL OR t.byline IS NOT NULL);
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
