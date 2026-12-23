-- A customer who signed up, was never approved, and asked to erase their records. Until now the
-- request held the sign-up back for good (migration 0034, foreign key), so its name and place
-- never came free. This migration lets such a sign-up go, and keeps what is still owed to the
-- customer on record in `portal.erasure_owed` until the sign-in account and the trials are dealt
-- with: only the sign-up's key is kept, the moment of the request, and two moments that are
-- set by whatever does that work.
--
-- `portal.expire_signups` is dropped and made again with one argument: the tenants the owner
-- has approved. The argument can only keep a sign-up, never let one go, and a null list (or a
-- null inside it) is refused before anything is read. A sign-up is a candidate when it is 30
-- days old or has a request to erase still in state `requested`. Every other rule of 0034 is
-- kept: the locks, approval and payment, placement, and a sign-up another record names is held
-- back and counted. A sign-up with a request and any sign of money owed, an invoice reference
-- or a payment state other than unpaid, is held back at any age.
--
-- `portal.accept_signup` (two arguments) and a new trigger on `portal.demo_request` refuse a
-- key that is owed. Nothing is granted to the visitor-facing roles on the new table.
CREATE TABLE "portal"."erasure_owed" (
	"signup_key" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"account_removed_at" timestamp with time zone,
	"trials_erased_at" timestamp with time zone,
	CONSTRAINT "erasure_owed_signup_key_shape" CHECK ("portal"."erasure_owed"."signup_key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
REVOKE ALL ON TABLE "portal"."erasure_owed" FROM PUBLIC;
--> statement-breakpoint
-- The row is done with once both moments are set: nothing is kept after the account and the
-- trials have been dealt with.
CREATE FUNCTION portal.erasure_owed_settled() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.account_removed_at IS NOT NULL AND NEW.trials_erased_at IS NOT NULL THEN
    DELETE FROM portal.erasure_owed AS o WHERE o.signup_key = NEW.signup_key;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER erasure_owed_settled AFTER INSERT OR UPDATE ON portal.erasure_owed
  FOR EACH ROW EXECUTE FUNCTION portal.erasure_owed_settled();
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.erasure_owed_settled() FROM PUBLIC;
--> statement-breakpoint
DROP FUNCTION portal.expire_signups();
--> statement-breakpoint
CREATE FUNCTION portal.expire_signups(p_approved uuid[]) RETURNS TABLE (freed integer, held_back integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- How long a sign-up that was never approved or paid is kept. The one place it is set.
  signup_expiry constant interval := interval '30 days';
  v_tenant uuid;
  v_account uuid;
  v_org text;
  v_key text;
  v_placed boolean;
  v_requested_at timestamp with time zone;
BEGIN
  -- Refused before anything is read: a missing list, or a null in it, would let nothing be judged.
  IF p_approved IS NULL OR EXISTS (SELECT 1 FROM unnest(p_approved) AS x WHERE x IS NULL) THEN
    RAISE EXCEPTION 'the list of approved tenants is missing or holds a null'
      USING ERRCODE = 'null_value_not_allowed', CONSTRAINT = 'signup_expiry_list_known';
  END IF;
  freed := 0;
  held_back := 0;
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));

  FOR v_tenant IN
    SELECT r.tenant_id
      FROM portal.tenant_register AS r
      JOIN portal.account AS a ON a.account_id = r.account_id
     WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
       AND a.signup_key IS NOT NULL
       AND (r.created_at <= now() - signup_expiry
            OR EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e
                        WHERE e.tenant_id = r.tenant_id AND e.status = 'requested'))
       AND NOT (r.tenant_id = ANY (p_approved))
       AND NOT EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = r.tenant_id)
       AND NOT EXISTS (
         SELECT 1 FROM portal.tenant_billing AS b
          WHERE b.tenant_id = r.tenant_id AND b.payment_state = 'paid'
       )
     ORDER BY r.created_at, r.tenant_id
  LOOP
    -- Win the register row, then the billing row, and read everything again from there.
    SELECT r.account_id, a.identity_org_id, a.signup_key,
           (r.ring IS NOT NULL OR r.host IS NOT NULL OR r.slot IS NOT NULL
            OR r.app_host_port IS NOT NULL OR r.app_host_uid IS NOT NULL
            OR r.state_folder IS NOT NULL OR r.media_folder IS NOT NULL
            OR r.media_bucket IS NOT NULL OR r.image_digest IS NOT NULL)
      INTO v_account, v_org, v_key, v_placed
      FROM portal.tenant_register AS r
      JOIN portal.account AS a ON a.account_id = r.account_id
     WHERE r.tenant_id = v_tenant
       AND r.kind = 'REAL' AND r.tenant_name IS NOT NULL
       AND a.signup_key IS NOT NULL
       AND (r.created_at <= now() - signup_expiry
            OR EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e
                        WHERE e.tenant_id = r.tenant_id AND e.status = 'requested'))
       FOR UPDATE OF r;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    PERFORM 1 FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant FOR UPDATE;
    IF v_tenant = ANY (p_approved)
       OR EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = v_tenant)
       OR EXISTS (
         SELECT 1 FROM portal.tenant_billing AS b
          WHERE b.tenant_id = v_tenant AND b.payment_state = 'paid'
       ) THEN
      CONTINUE;
    END IF;
    IF v_placed OR v_org <> 'pending:' || v_key THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;
    -- A request to erase and an invoice reference, or a customer marked overdue: money may be
    -- on its way or owed, and this row is the only record of it. The two are typed on separate
    -- forms, so either one alone is enough. Held back at any age, and the request stays.
    IF EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e
                WHERE e.tenant_id = v_tenant AND e.status = 'requested')
       AND EXISTS (SELECT 1 FROM portal.tenant_billing AS b
                    WHERE b.tenant_id = v_tenant
                      AND (b.billing_reference IS NOT NULL OR b.payment_state <> 'unpaid')) THEN
      held_back := held_back + 1;
      CONTINUE;
    END IF;

    BEGIN
      -- A request in state `requested` is taken here and what is owed is kept. A request in
      -- any other state stays, and the foreign key holds the sign-up back as before.
      v_requested_at := NULL;
      DELETE FROM portal.tenant_erasure_request AS e
       WHERE e.tenant_id = v_tenant AND e.status = 'requested'
       RETURNING e.requested_at INTO v_requested_at;
      IF v_requested_at IS NOT NULL THEN
        INSERT INTO portal.erasure_owed (signup_key, requested_at) VALUES (v_key, v_requested_at)
        ON CONFLICT (signup_key) DO UPDATE
          SET requested_at = LEAST(portal.erasure_owed.requested_at, EXCLUDED.requested_at);
      END IF;
      -- What the customer wrote in the portal while they waited.
      DELETE FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant;
      DELETE FROM portal.document_acceptance AS d WHERE d.tenant_id = v_tenant;
      DELETE FROM portal.moderation_setting AS m WHERE m.tenant_id = v_tenant;
      DELETE FROM portal.support_access_request AS s WHERE s.tenant_id = v_tenant;
      DELETE FROM portal.professional_enquiry AS e WHERE e.tenant_id = v_tenant;
      DELETE FROM portal.tenant_history AS h WHERE h.tenant_id = v_tenant;
      DELETE FROM portal.tenant_register AS r WHERE r.tenant_id = v_tenant;
      DELETE FROM portal.account AS a
       WHERE a.account_id = v_account
         AND NOT EXISTS (SELECT 1 FROM portal.tenant_register AS o WHERE o.account_id = a.account_id);
      freed := freed + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      -- Another record names this tenant: everything above is undone, and it is kept.
      held_back := held_back + 1;
    END;
  END LOOP;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.expire_signups(uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION portal.expire_signups(uuid[]) TO portal_owner;
--> statement-breakpoint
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
  -- A customer who asked for their records to be erased does not sign up again under the same identity.
  IF EXISTS (SELECT 1 FROM portal.erasure_owed AS o WHERE o.signup_key = v_key) THEN
    RAISE EXCEPTION 'this identity has asked for its records to be erased'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'signup_erasure_owed';
  END IF;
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
-- A request for a demo is refused for an identity whose records are owed to erasure: that
-- identity could otherwise start a trial the later removal would not reach.
CREATE FUNCTION portal.demo_request_erasure_owed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- The same lock the sign-up takes, so a request and a sign-up for one identity never overlap.
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));
  IF EXISTS (
    SELECT 1 FROM portal.erasure_owed AS o
     WHERE o.signup_key = encode(sha256(convert_to(NEW.verified_subject, 'UTF8')), 'hex')
  ) THEN
    RAISE EXCEPTION 'this identity has asked for its records to be erased'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'demo_request_erasure_owed';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.demo_request_erasure_owed() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER demo_request_erasure_owed BEFORE INSERT ON portal.demo_request
  FOR EACH ROW EXECUTE FUNCTION portal.demo_request_erasure_owed();
--> statement-breakpoint
