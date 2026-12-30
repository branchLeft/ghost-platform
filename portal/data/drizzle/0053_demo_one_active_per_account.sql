-- An account holds at most one active demo slot (workspace#4346). A demo is active while the
-- latest state recorded for its demo_id is not PURGED, PROMOTED, KILLED or FAILED; a demo with
-- no state yet is active. The rule reads state, so a partial unique index cannot express it: a
-- BEFORE trigger on tenant_register refuses a second DEMO row on an account that already holds
-- an active demo. The account's advisory lock serialises two claims that race. The function
-- runs as its definer so the check sees every row whichever role writes the register, and the
-- refusal carries the constraint name the application maps to a clear refusal.
CREATE FUNCTION "portal"."refuse_second_active_demo"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.kind = 'DEMO' AND NEW.account_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('portal.demo_account:' || NEW.account_id::text, 0));
    IF EXISTS (
      SELECT 1
        FROM portal.tenant_register AS t
       WHERE t.account_id = NEW.account_id
         AND t.kind = 'DEMO'
         AND t.tenant_id <> NEW.tenant_id
         AND t.demo_id IS NOT NULL
         AND COALESCE(
               (SELECT e.to_state FROM portal.demo_state_event AS e
                 WHERE e.demo_id = t.demo_id
                 ORDER BY e.sequence DESC LIMIT 1),
               'VERIFIED')
             NOT IN ('PURGED', 'PROMOTED', 'KILLED', 'FAILED')
    ) THEN
      RAISE EXCEPTION 'the account already holds an active demo'
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'tenant_register_one_active_demo_per_account';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."refuse_second_active_demo"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "tenant_register_one_active_demo_per_account"
  BEFORE INSERT OR UPDATE OF "kind", "account_id", "demo_id" ON "portal"."tenant_register"
  FOR EACH ROW EXECUTE FUNCTION "portal"."refuse_second_active_demo"();
