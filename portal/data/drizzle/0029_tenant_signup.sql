ALTER TABLE "portal"."account" ADD COLUMN "signup_key" text;--> statement-breakpoint
ALTER TABLE "portal"."account" ADD CONSTRAINT "account_signup_key_unique" UNIQUE("signup_key");--> statement-breakpoint
ALTER TABLE "portal"."account" ADD CONSTRAINT "account_signup_key_shape" CHECK ("portal"."account"."signup_key" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
-- A sign-up makes the customer's record and reserves its site name, in one step
-- the database decides. The visitor-facing role is given no table: the only way
-- for it to start a tenant is to call portal.accept_signup, which takes the
-- verified subject and the chosen name, and nothing else. Everything else on the
-- row (kind, place, tier, limits, organisation) is fixed here, so no argument can
-- set it. Nobody holds EXECUTE on it until a separate change gives it to the front
-- door's role; the provisioning command pins that.
--
-- The name's shape, its being free, not reserved and not a look-alike of a held
-- or reserved name are all decided here, so a caller that skips the data layer is
-- held to the same rules. A refusal says which rule in its constraint name and
-- never carries a name. The register row is the one authority for names: a row is
-- never deleted by any role, so an abandoned sign-up and a tenant that left both
-- keep their name for good.
--
-- The identity organisation does not exist yet when a visitor signs up. The row
-- holds a placeholder, 'pending:' and the SHA-256 of the subject (lower-case hex),
-- which no identity-provider organisation id can equal. The same digest is kept as
-- account.signup_key, and that column, not the placeholder, is what makes a repeat of
-- the same sign-up one row and holds each identity to one open sign-up: a later job
-- replaces the placeholder with the real organisation id, and the key stays. Nothing
-- else of the visitor is stored: no address and no plain subject. Tenant erasure
-- nulls the key (erase_tenant_history, below).

-- Two names are look-alikes when this gives them the same text: case and hyphens
-- do not count, a zero reads as an o, a one or an i as an l, rn as m and vv as w.
CREATE FUNCTION portal.name_skeleton(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT replace(replace(translate(replace(lower(p_name), '-', ''), '01i', 'oll'), 'rn', 'm'), 'vv', 'w')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.name_skeleton(text) FROM PUBLIC;
--> statement-breakpoint
-- Runs with its owner's rights: it writes the register and the account, which the
-- visitor-facing role holds no privilege on. Its search_path is fixed and it names
-- every object by schema. Returns 'created', or 'repeat' when this subject already
-- signed up under this name.
CREATE FUNCTION portal.accept_signup(p_subject text, p_name text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The names the platform itself uses: the public register's infrastructure names and
  -- tenant zero, the sign-in service's reserved slugs, every host the repository names
  -- (infra/hosts/projects.ts, and the inventory's hyphenless spellings), the Hetzner
  -- projects, the placement rings and tiers, the products, and the platform's host
  -- labels and brand names. Hyphens do not count (see name_skeleton), so each reads the
  -- same with or without one. A test reads every one of those sources and fails when a
  -- name in it is not reserved here.
  reserved constant text[] := ARRAY[
    'website', 'edge', 'db', 'monitoring', 'nextcloud1', 'mail-spool', 'publicpress-website', 'blog',
    'owner', 'branchleft-owner', 'console', 'portal', 'frontdoor', 'prospects', 'identity', 'admin',
    'mx1', 'edge1', 'edge-t', 'ops1', 'app1', 'app-t1', 'db1', 'db-t1', 'demo1', 'micros1',
    'mail', 'org', 'tenants', 'demos', 'dns', 'backup', 'demo-dns',
    'slot-0', 'entry', 'professional', 'essential',
    'ghost', 'nextcloud', 'branchleft', 'publicpress', 'trypublicpress',
    'www', 'api', 'app', 'apps', 'id', 'sites', 'start', 'status', 'staging',
    'demo', 'demo-tenant', 'support', 'help', 'login', 'static', 'assets', 'cdn', 'smtp',
    'ns1', 'ns2', 'root', 'test'
  ];
  -- Unapproved sign-ups held at once. The approval API stops answering above 10,000
  -- register rows, so strangers must not be able to fill the register.
  signup_cap constant integer := 500;
  v_key text;
  v_org text;
  v_account uuid;
  v_skeleton text;
  v_unapproved integer;
BEGIN
  IF p_subject IS NULL OR length(btrim(p_subject)) = 0 OR length(p_subject) > 255 THEN
    RAISE EXCEPTION 'the sign-up has no usable identity'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'signup_subject_known';
  END IF;
  IF p_name IS NULL OR p_name !~ '^[a-z][a-z0-9-]{1,24}[a-z0-9]$' OR position('--' IN p_name) > 0 THEN
    RAISE EXCEPTION 'the sign-up name is not acceptable'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'signup_name_shape';
  END IF;

  -- One sign-up at a time, so the look-alike check sees every name already won.
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));

  v_key := encode(sha256(convert_to(p_subject, 'UTF8')), 'hex');
  v_org := 'pending:' || v_key;
  SELECT a.account_id INTO v_account
    FROM portal.account AS a
   WHERE a.signup_key = v_key;
  IF FOUND THEN
    IF EXISTS (
      SELECT 1 FROM portal.tenant_register AS r
       WHERE r.account_id = v_account AND r.tenant_name = p_name
    ) THEN
      RETURN 'repeat';
    END IF;
    RAISE EXCEPTION 'this identity already has an open sign-up'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'signup_already_open';
  END IF;

  -- A repeat has been answered; a new sign-up is refused once too many wait for approval.
  -- The check is under the lock, so racing sign-ups cannot pass it together.
  SELECT count(*) INTO v_unapproved
    FROM portal.tenant_register AS r
   WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM portal.approval AS a WHERE a.tenant_id = r.tenant_id);
  IF v_unapproved >= signup_cap THEN
    RAISE WARNING 'portal.accept_signup: signup_capacity reached, % unapproved sign-ups held, no new sign-up accepted', v_unapproved;
    RAISE EXCEPTION 'too many sign-ups are waiting for approval'
      USING ERRCODE = 'configuration_limit_exceeded', CONSTRAINT = 'signup_capacity';
  END IF;

  v_skeleton := portal.name_skeleton(p_name);
  -- Reserved, or a reserved name with a slot number after it (app-t1-3, entry-2), or
  -- shaped like a host or slot name of a host not yet named anywhere.
  IF p_name = ANY (reserved)
     OR p_name ~ '^(app|db|edge|ops|micros|mx|demo)-?t?[0-9]+(-[0-9]+)?$'
     OR v_skeleton IN (SELECT portal.name_skeleton(x) FROM unnest(reserved) AS x)
     OR portal.name_skeleton(regexp_replace(p_name, '-[0-9]+$', ''))
        IN (SELECT portal.name_skeleton(x) FROM unnest(reserved) AS x) THEN
    RAISE EXCEPTION 'the sign-up name is reserved'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'signup_name_reserved';
  END IF;
  IF EXISTS (SELECT 1 FROM portal.tenant_register AS r WHERE r.tenant_name = p_name) THEN
    RAISE EXCEPTION 'the sign-up name is taken'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'tenant_register_tenant_name_unique';
  END IF;
  IF EXISTS (
    SELECT 1 FROM portal.tenant_register AS r
     WHERE r.tenant_name IS NOT NULL AND portal.name_skeleton(r.tenant_name) = v_skeleton
  ) THEN
    RAISE EXCEPTION 'the sign-up name is too like a name already held'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'signup_name_lookalike';
  END IF;

  -- The label the history keeps is this function's own, whatever the caller bound.
  PERFORM set_config('portal.changed_by', 'signup', true);
  INSERT INTO portal.account (identity_org_id, signup_key) VALUES (v_org, v_key)
  RETURNING account_id INTO v_account;
  INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, tenant_name, account_id)
  VALUES (gen_random_uuid(), v_org, 'REAL', p_name, v_account);
  RETURN 'created';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.accept_signup(text, text) FROM PUBLIC;
--> statement-breakpoint
-- Tenant erasure also removes what ties the tenant to the identity that signed up. This
-- replaces migration 0025's function whole, with the same guard and the same history
-- step, and adds two more. The account's signup_key is nulled, unless another tenant of
-- the account has not yet reached key_destroyed; and a 'pending:' placeholder
-- organisation, which carries the same digest, is overwritten on the tenant's register
-- row and (when the key is nulled) on its account, so the digest is left in no row. It
-- runs with its owner's rights, a fixed search_path and every object named by schema.
-- The return value still counts history rows only.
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
