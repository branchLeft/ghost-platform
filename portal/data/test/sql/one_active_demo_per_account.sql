-- Issue workspace#4346: an account holds at most one active demo slot. The rule is a
-- trigger on portal.tenant_register (the table the database itself refuses the second
-- DEMO row in), so a bypass of the claim API still hits it. Run as a superuser against a
-- database migrated to the head of drizzle/:
--   psql -v ON_ERROR_STOP=1 -d <database> -f test/sql/one_active_demo_per_account.sql
-- Every check raises on failure; the whole script rolls back, so it leaves no rows.
BEGIN;

-- Helper: one demo_request row (only the NOT NULL columns and shapes the table needs).
CREATE FUNCTION pg_temp.new_demo(d uuid, addr text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO portal.demo_request (demo_id, verified_subject, verified_address,
    publication_name, new_to_ghost, outlet_type, explainer_wording)
  VALUES (d, 'Test Subject', addr, 'Test Publication', true, 'local', 'Explainer.');
$$;

-- Helper: the demo's state chain, from VERIFIED through CLAIMED.
CREATE FUNCTION pg_temp.claim(d uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO portal.demo_state_event (demo_id, sequence, to_state)
    VALUES (d, 1, 'VERIFIED');
  INSERT INTO portal.demo_state_event (demo_id, sequence, previous_sequence, from_state, to_state)
    VALUES (d, 2, 1, 'VERIFIED', 'CLAIMED');
$$;

DO $$
DECLARE
  acct_a uuid := '4346a000-0000-4000-8000-00000000000a';
  acct_b uuid := '4346b000-0000-4000-8000-00000000000b';
  demo1 uuid := '4346d001-0000-4000-8000-000000000001';
  demo2 uuid := '4346d002-0000-4000-8000-000000000002';
  demo3 uuid := '4346d003-0000-4000-8000-000000000003';
  demo4 uuid := '4346d004-0000-4000-8000-000000000004';
  refused boolean;
  got text;
BEGIN
  INSERT INTO portal.account (account_id, identity_org_id) VALUES (acct_a, 'org-4346-a');
  INSERT INTO portal.account (account_id, identity_org_id) VALUES (acct_b, 'org-4346-b');

  -- 1. The first demo on account A is accepted, and it becomes active when claimed.
  PERFORM pg_temp.new_demo(demo1, 'one@example.test');
  PERFORM pg_temp.claim(demo1);
  INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id)
    VALUES ('4346e001-0000-4000-8000-000000000001', 'org-4346-a', 'DEMO', acct_a, demo1);
  RAISE NOTICE 'ok 1: first active demo accepted';

  -- 2. A second demo claim on account A, while demo1 is active, is refused by the database.
  PERFORM pg_temp.new_demo(demo2, 'two@example.test');
  PERFORM pg_temp.claim(demo2);
  refused := false;
  BEGIN
    INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id)
      VALUES ('4346e002-0000-4000-8000-000000000002', 'org-4346-a', 'DEMO', acct_a, demo2);
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
    refused := got = 'tenant_register_one_active_demo_per_account';
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'TEST FAILED 2: a second active demo on one account was accepted';
  END IF;
  RAISE NOTICE 'ok 2: second active demo refused by the database';

  -- 3. The same refusal holds when the demo has no state yet (a new claim).
  PERFORM pg_temp.new_demo(demo3, 'three@example.test');
  refused := false;
  BEGIN
    INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id)
      VALUES ('4346e003-0000-4000-8000-000000000003', 'org-4346-a', 'DEMO', acct_a, demo3);
  EXCEPTION WHEN check_violation THEN
    refused := true;
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'TEST FAILED 3: a demo with no state yet was accepted beside an active one';
  END IF;
  RAISE NOTICE 'ok 3: unstated demo refused beside an active demo';

  -- 4. Another account is not affected by account A's active demo.
  PERFORM pg_temp.new_demo(demo4, 'four@example.test');
  PERFORM pg_temp.claim(demo4);
  INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id)
    VALUES ('4346e004-0000-4000-8000-000000000004', 'org-4346-b', 'DEMO', acct_b, demo4);
  RAISE NOTICE 'ok 4: another account''s demo accepted';

  -- 5. Once demo1 is KILLED (a terminal state), account A may claim again.
  INSERT INTO portal.demo_state_event (demo_id, sequence, previous_sequence, from_state, to_state)
    VALUES (demo1, 3, 2, 'CLAIMED', 'KILLED');
  INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id)
    VALUES ('4346e002-0000-4000-8000-000000000002', 'org-4346-a', 'DEMO', acct_a, demo2);
  RAISE NOTICE 'ok 5: a new demo accepted after the first is KILLED';
END
$$;

ROLLBACK;
