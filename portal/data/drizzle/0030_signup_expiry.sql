-- An abandoned sign-up frees its name. A sign-up holds a site name and one of the 500
-- places for sign-ups waiting for approval (migration 0029); one the owner never
-- approved, and whose invoice was never recorded as paid, is let go 30 days after it was
-- made: its register row, its history, its unpaid billing record and its account are
-- removed, so the name can be taken again and the identity can sign up again.
--
-- What is never let go: a sign-up with any approval (an approval is never removed, so an
-- approved customer keeps the name for good, a departed one included), one whose billing
-- record says paid, one that was not made by a sign-up (no signup_key: the tenants the
-- owner registered by hand), one that has a place or a site (a ring, host or slot, a port,
-- user id, state or media folder, bucket or image: counted as held back, approved or not),
-- one under an erasure request or holding any other record (the foreign keys refuse, and
-- the sign-up is counted as held back), and one whose account already names a real
-- identity organisation. Only the identity command could remove that organisation, so the
-- row is counted as held back and left alone.
--
-- This function sees only the approvals the database holds. An approval the approval API
-- holds and the database does not (a lost write) is the console's to write first: the
-- console calls this only straight after it has written every approval the API lists, and
-- not while it is sending one, and frees nothing on a tick where it could not.
--
-- Nothing else about it is a hand step: the console's own timer calls this function.
-- It runs with its owner's rights, a fixed search_path and every object named by schema,
-- takes no argument (so no caller can shorten the 30 days), and only the owner role may
-- call it. Returns how many sign-ups it freed and how many were old enough but held back.
--
-- Locks. It takes the lock accept_signup takes, so a sign-up and an expiry never overlap.
-- For each sign-up it then locks the register row FOR UPDATE, which an approval or a
-- billing row inserted for that tenant also needs (a foreign key takes a shared lock on
-- the row it names), and the billing row FOR UPDATE, which a payment changing it needs. It
-- decides only after holding both, from rows read after the locks were won, so a payment
-- or an approval that is already in flight when it gets there is committed first and is
-- seen, and the sign-up is kept. One that arrives after the row is gone is refused by its
-- own foreign key.
CREATE FUNCTION portal.expire_signups() RETURNS TABLE (freed integer, held_back integer)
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
REVOKE ALL ON FUNCTION portal.expire_signups() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION portal.expire_signups() TO portal_owner;
