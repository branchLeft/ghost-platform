-- The sign-in service's public register lists `activitypub` as an infrastructure name.
-- Migration 0029 left it out of the reserved names, so a sign-up could take it. This
-- replaces portal.accept_signup with the same body and one more reserved name.
-- It is a function replacement only: the owner, the search_path and the grants that
-- migration 0029 set are kept by CREATE OR REPLACE, so none is set here.
CREATE OR REPLACE FUNCTION portal.accept_signup(p_subject text, p_name text) RETURNS text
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
    'website', 'edge', 'db', 'monitoring', 'nextcloud1', 'mail-spool', 'publicpress-website', 'blog', 'activitypub',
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
