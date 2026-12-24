-- The customer's own words for their site, given at sign-up: the publication's name, which
-- becomes the site's title, and an optional tagline. Two new nullable columns on the
-- register, and a second form of portal.accept_signup that takes them. Additive: the release
-- in service calls the two-argument form, which is unchanged and stays.
ALTER TABLE "portal"."tenant_register" ADD COLUMN "publication_name" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD COLUMN "tagline" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_publication_name_shape" CHECK (char_length("portal"."tenant_register"."publication_name") <= 100 AND "portal"."tenant_register"."publication_name" ~ '^(?![-\s])[^\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$');--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_tagline_shape" CHECK (char_length("portal"."tenant_register"."tagline") <= 200 AND "portal"."tenant_register"."tagline" ~ '^(?![-\s])[^\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$');--> statement-breakpoint
-- The sign-up with the customer's words. The two-argument function (migration 0029) makes
-- the record and decides every rule about the subject and the site name; this one adds the
-- words to the row it made, in the same transaction, so a refused word leaves no sign-up. The
-- table's checks hold the words' shape. A repeat of the same sign-up writes nothing, as
-- before. Runs with its owner's rights, for the same reason: the visitor-facing role holds no
-- privilege on the register. Its search_path is fixed and it names every object by schema.
CREATE FUNCTION portal.accept_signup(p_subject text, p_name text, p_publication_name text, p_tagline text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_outcome text;
BEGIN
  v_outcome := portal.accept_signup(p_subject, p_name);
  IF v_outcome = 'created' THEN
    UPDATE portal.tenant_register AS r
       SET publication_name = p_publication_name, tagline = p_tagline
     WHERE r.tenant_name = p_name;
  END IF;
  RETURN v_outcome;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.accept_signup(text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
-- Tenant erasure also empties the two words: they are the customer's own data. This replaces
-- migration 0029's function whole, with the same guard and the same steps, and adds that one.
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
--> statement-breakpoint
-- The controller makes the site's title and tagline from these two, and the provisioning
-- API's role reads what the controller reads.
GRANT SELECT ("publication_name", "tagline") ON "portal"."tenant_register" TO portal_controller;--> statement-breakpoint
GRANT SELECT ("publication_name", "tagline") ON "portal"."tenant_register" TO portal_provisioning_api;
