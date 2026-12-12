-- Gives an approved customer's sign-up its identity organisation, from the database side.
-- Two functions run with their owner's rights, so the one role that calls them holds no
-- privilege on any table: it can read the short list of sign-ups waiting for an organisation
-- (the site name, the key and the account, nothing else) and record the organisation id a
-- later program made for one. The organisation itself is made elsewhere, by a program that
-- holds the identity credential and no database login.
--
-- A sign-up waits for an organisation when it is a real tenant with a name, an onboarding
-- approval and a placement, its account holds a signup key, and both the account and the
-- register row still hold the placeholder that key makes ('pending:' and the key). A tenant
-- with a departure approval or an erasure request is never listed or attached.

CREATE FUNCTION portal.signups_awaiting_organisation()
RETURNS TABLE (account_id uuid, site_name text, signup_key text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.account_id, r.tenant_name, a.signup_key
    FROM portal.account AS a
    JOIN portal.tenant_register AS r ON r.account_id = a.account_id
   WHERE r.kind = 'REAL'
     AND r.tenant_name IS NOT NULL
     AND r.ring IS NOT NULL AND r.host IS NOT NULL AND r.slot IS NOT NULL
     AND a.signup_key ~ '^[0-9a-f]{64}$'
     AND a.identity_org_id = 'pending:' || a.signup_key
     AND r.zitadel_org_id = 'pending:' || a.signup_key
     AND EXISTS (
       SELECT 1 FROM portal.approval AS p
        WHERE p.tenant_id = r.tenant_id AND NOT (p.scopes @> ARRAY['departure']::text[])
     )
     AND NOT EXISTS (
       SELECT 1 FROM portal.approval AS p
        WHERE p.tenant_id = r.tenant_id AND p.scopes @> ARRAY['departure']::text[]
     )
     AND NOT EXISTS (
       SELECT 1 FROM portal.tenant_erasure_request AS e WHERE e.tenant_id = r.tenant_id
     )
   ORDER BY a.created_at, a.account_id
   LIMIT 100
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.signups_awaiting_organisation() FROM PUBLIC;
--> statement-breakpoint
-- Changes an account's placeholder to the real organisation id, once, on the account and on
-- the register row that holds it (a placeholder is unique, so one row at most does). Returns the organisation id the account holds
-- afterwards: the one given when it was attached now or already; otherwise what is there (the
-- placeholder when the sign-up is not attachable, such as a departed tenant, or a different
-- real id, which the caller reports as drift). It never replaces a real id. It refuses an
-- id that is not a plain organisation id (`pending:`, `none:` and `erased:` have a colon),
-- an id any other account or register row holds, and an account that does not exist.
CREATE FUNCTION portal.attach_organisation(p_account uuid, p_organisation text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_held text;
  v_key text;
BEGIN
  IF p_account IS NULL THEN
    RAISE EXCEPTION 'no account was named'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'attach_organisation_account_known';
  END IF;
  IF p_organisation IS NULL OR p_organisation !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN
    RAISE EXCEPTION 'the organisation id is not a plain organisation id'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'attach_organisation_shape';
  END IF;

  -- One attach per account at a time: a second one waits, then finds what the first left.
  SELECT a.identity_org_id, a.signup_key INTO v_held, v_key
    FROM portal.account AS a
   WHERE a.account_id = p_account
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such account'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'attach_organisation_account_known';
  END IF;

  -- Not a placeholder with its key: a real id is already there (or it was erased); say what it is.
  IF v_key IS NULL OR v_held <> 'pending:' || v_key THEN
    RETURN v_held;
  END IF;

  IF EXISTS (
       SELECT 1 FROM portal.account AS o
        WHERE o.identity_org_id = p_organisation AND o.account_id <> p_account
     )
     OR EXISTS (
       SELECT 1 FROM portal.tenant_register AS o
        WHERE o.zitadel_org_id = p_organisation AND o.account_id IS DISTINCT FROM p_account
     ) THEN
    RAISE EXCEPTION 'another account holds that organisation'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'attach_organisation_taken';
  END IF;

  -- Nothing is attached to a departed tenant, nor to one never approved and placed: the
  -- register row that holds the placeholder must qualify now (at the time of the write, not
  -- of the list).
  IF NOT EXISTS (
       SELECT 1 FROM portal.tenant_register AS r
        WHERE r.account_id = p_account
          AND r.kind = 'REAL'
          AND r.tenant_name IS NOT NULL
          AND r.ring IS NOT NULL AND r.host IS NOT NULL AND r.slot IS NOT NULL
          AND r.zitadel_org_id = v_held
          AND EXISTS (
            SELECT 1 FROM portal.approval AS p
             WHERE p.tenant_id = r.tenant_id AND NOT (p.scopes @> ARRAY['departure']::text[])
          )
          AND NOT EXISTS (
            SELECT 1 FROM portal.approval AS p
             WHERE p.tenant_id = r.tenant_id AND p.scopes @> ARRAY['departure']::text[]
          )
          AND NOT EXISTS (
            SELECT 1 FROM portal.tenant_erasure_request AS e WHERE e.tenant_id = r.tenant_id
          )
     ) THEN
    RETURN v_held;
  END IF;

  UPDATE portal.tenant_register AS r
     SET zitadel_org_id = p_organisation
   WHERE r.account_id = p_account
     AND r.zitadel_org_id = v_held;
  UPDATE portal.account AS a
     SET identity_org_id = p_organisation
   WHERE a.account_id = p_account;
  RETURN p_organisation;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.attach_organisation(uuid, text) FROM PUBLIC;
