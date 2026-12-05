ALTER TABLE "portal"."tenant_history" DROP CONSTRAINT "tenant_history_value_changed";--> statement-breakpoint
ALTER TABLE "portal"."tenant_history" ADD COLUMN "values_erased" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "portal"."tenant_history" ADD CONSTRAINT "tenant_history_value_changed" CHECK (("portal"."tenant_history"."old_value" IS DISTINCT FROM "portal"."tenant_history"."new_value") OR "portal"."tenant_history"."values_erased");--> statement-breakpoint
-- The erasure step's narrow exception to the history's append-only rule. Once a
-- tenant's erasure reaches key_destroyed, this nulls the identifying values in
-- that tenant's history: the old and new value of its mail_domain and host rows,
-- and changed_by on every row. The rows stay as the audit trail, with their field,
-- time and changed_by_login. It is the one UPDATE the history allows, and only
-- through this function, which runs with its owner's rights, so its search_path is
-- fixed and it names every object by schema. Nothing else can update or delete a
-- history row. It refuses a tenant whose erasure has not reached key_destroyed.
-- Only the owner role may call it; the provisioning command pins its
-- definition and its grant (M09, M10). It returns the number of rows it touched.
CREATE FUNCTION portal.erase_tenant_history(p_tenant_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  touched integer;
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
  RETURN touched;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.erase_tenant_history(uuid) FROM PUBLIC;