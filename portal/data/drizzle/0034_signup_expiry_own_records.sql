-- A customer can sign in to the portal from the moment they sign up, so a sign-up that is
-- never approved may have written there: documents accepted, moderation settings, a request
-- for support access, an enquiry. Each names the tenant, and any one of them made
-- `portal.expire_signups` (migration 0030) hold the sign-up back at every run, for good: its
-- name and its place among the 500 never came free.
--
-- The function is replaced whole, with one step added: an expired sign-up takes those four
-- records with it. A request to erase is not one of them. It still holds the sign-up back, as
-- in 0030, so it stays on the owner's list and is not lost: what the person is owed reaches
-- further than these rows. Nothing completes such a request yet for a customer who was never
-- approved, so until something does, it keeps the name and the place too.
-- Every other rule is as before: who is let go, the 30 days, the locks, and that a sign-up
-- any other record names is held back and counted. Its owner and its one grant are kept.
CREATE OR REPLACE FUNCTION portal.expire_signups() RETURNS TABLE (freed integer, held_back integer)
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
BEGIN
  freed := 0;
  held_back := 0;
  PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));

  FOR v_tenant IN
    SELECT r.tenant_id
      FROM portal.tenant_register AS r
      JOIN portal.account AS a ON a.account_id = r.account_id
     WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
       AND a.signup_key IS NOT NULL
       AND r.created_at <= now() - signup_expiry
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
       AND r.created_at <= now() - signup_expiry
       FOR UPDATE OF r;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    PERFORM 1 FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant FOR UPDATE;
    IF EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = v_tenant)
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

    BEGIN
      DELETE FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant;
      -- What the customer wrote in the portal while they waited.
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
