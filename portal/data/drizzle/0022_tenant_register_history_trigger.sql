-- Every change to a tenant's settings or placement writes its history row in
-- the same transaction, from the database, so no write path can skip it. The
-- tenant role changes its own federation switch and holds no privilege on the
-- history table, so the trigger function runs as its owner (the migrator,
-- which owns the table). It is the one definer-rights function the portal
-- database holds: its search_path is fixed, it names every object by schema,
-- nobody may call it, and the provisioning command pins its definition.
--
-- On an INSERT each field that holds a value is recorded from unset. On an
-- UPDATE each field whose value changed is recorded, old and new, as text; a
-- statement that sets a value to what it was records nothing. `changed_by` is
-- the label the caller bound in `portal.changed_by` (null when it bound none);
-- `changed_by_login` is the database login, which a caller cannot choose.
CREATE FUNCTION portal.record_tenant_register_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  author text := left(nullif(btrim(current_setting('portal.changed_by', true)), ''), 200);
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO portal.tenant_history (tenant_id, field, old_value, new_value, changed_by, changed_by_login)
    SELECT NEW.tenant_id, f.field, NULL, f.new_value, author, session_user
      FROM (VALUES
        ('tier', NEW.tier),
        ('limit_storage_mb', NEW.limit_storage_mb::text),
        ('limit_monthly_mail', NEW.limit_monthly_mail::text),
        ('limit_memory_mb', NEW.limit_memory_mb::text),
        ('mail_domain', NEW.mail_domain),
        ('mail_dkim_selector', NEW.mail_dkim_selector),
        ('federation_enabled', NEW.federation_enabled::text),
        ('ring', NEW.ring),
        ('host', NEW.host),
        ('slot', NEW.slot::text)
      ) AS f(field, new_value)
     WHERE f.new_value IS NOT NULL;
  ELSE
    INSERT INTO portal.tenant_history (tenant_id, field, old_value, new_value, changed_by, changed_by_login)
    SELECT NEW.tenant_id, f.field, f.old_value, f.new_value, author, session_user
      FROM (VALUES
        ('tier', OLD.tier, NEW.tier),
        ('limit_storage_mb', OLD.limit_storage_mb::text, NEW.limit_storage_mb::text),
        ('limit_monthly_mail', OLD.limit_monthly_mail::text, NEW.limit_monthly_mail::text),
        ('limit_memory_mb', OLD.limit_memory_mb::text, NEW.limit_memory_mb::text),
        ('mail_domain', OLD.mail_domain, NEW.mail_domain),
        ('mail_dkim_selector', OLD.mail_dkim_selector, NEW.mail_dkim_selector),
        ('federation_enabled', OLD.federation_enabled::text, NEW.federation_enabled::text),
        ('ring', OLD.ring, NEW.ring),
        ('host', OLD.host, NEW.host),
        ('slot', OLD.slot::text, NEW.slot::text)
      ) AS f(field, old_value, new_value)
     WHERE f.old_value IS DISTINCT FROM f.new_value;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.record_tenant_register_history() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER tenant_register_history
AFTER INSERT OR UPDATE ON portal.tenant_register
FOR EACH ROW EXECUTE FUNCTION portal.record_tenant_register_history();
--> statement-breakpoint
-- The state each existing tenant had when the history began, so the history of
-- every tenant starts from what it held and the current row can be rebuilt from it.
INSERT INTO portal.tenant_history (tenant_id, field, old_value, new_value, changed_by, changed_by_login)
SELECT r.tenant_id, 'federation_enabled', NULL, r.federation_enabled::text, 'migration', session_user
  FROM portal.tenant_register r;
