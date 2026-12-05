-- The register's facts for the provisioning controller (migration 0023) join the
-- settings and placement the history already records: every change to one is
-- written to the history in the same transaction, from the database, so no
-- write path can skip it. The function is the one 0022 made, replaced whole
-- with the nine new fields added; it keeps its definer rights, its fixed
-- search_path and its closed grants, and the provisioning command pins the
-- new definition.
CREATE OR REPLACE FUNCTION portal.record_tenant_register_history() RETURNS trigger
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
        ('slot', NEW.slot::text),
        ('app_host_port', NEW.app_host_port::text),
        ('app_host_uid', NEW.app_host_uid::text),
        ('state_folder', NEW.state_folder),
        ('media_folder', NEW.media_folder),
        ('media_bucket', NEW.media_bucket),
        ('image_digest', NEW.image_digest),
        ('mail_enabled', NEW.mail_enabled::text),
        ('backups_enabled', NEW.backups_enabled::text),
        ('media_mode', NEW.media_mode)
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
        ('slot', OLD.slot::text, NEW.slot::text),
        ('app_host_port', OLD.app_host_port::text, NEW.app_host_port::text),
        ('app_host_uid', OLD.app_host_uid::text, NEW.app_host_uid::text),
        ('state_folder', OLD.state_folder, NEW.state_folder),
        ('media_folder', OLD.media_folder, NEW.media_folder),
        ('media_bucket', OLD.media_bucket, NEW.media_bucket),
        ('image_digest', OLD.image_digest, NEW.image_digest),
        ('mail_enabled', OLD.mail_enabled::text, NEW.mail_enabled::text),
        ('backups_enabled', OLD.backups_enabled::text, NEW.backups_enabled::text),
        ('media_mode', OLD.media_mode, NEW.media_mode)
      ) AS f(field, old_value, new_value)
     WHERE f.old_value IS DISTINCT FROM f.new_value;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- The state each existing tenant had when these fields joined the history: the
-- three that carry a default. The others are unset, which is what no row says.
INSERT INTO portal.tenant_history (tenant_id, field, old_value, new_value, changed_by, changed_by_login)
SELECT r.tenant_id, f.field, NULL, f.new_value, 'migration', session_user
  FROM portal.tenant_register r,
       LATERAL (VALUES
         ('mail_enabled', r.mail_enabled::text),
         ('backups_enabled', r.backups_enabled::text),
         ('media_mode', r.media_mode)
       ) AS f(field, new_value);
--> statement-breakpoint
-- The approvals are append-only. No role holds UPDATE or DELETE on them (the
-- manifest pins the grants); this refuses both, and TRUNCATE, to every login,
-- the table's owner included, so a grant added by mistake or by hand still
-- cannot change or take back a recorded approval. It runs with its caller's
-- rights: it only raises. Nobody may call it.
CREATE FUNCTION portal.refuse_approval_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'portal.approval is append-only: % is refused', TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.refuse_approval_change() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER approval_append_only
BEFORE UPDATE OR DELETE ON portal.approval
FOR EACH ROW EXECUTE FUNCTION portal.refuse_approval_change();
--> statement-breakpoint
CREATE TRIGGER approval_no_truncate
BEFORE TRUNCATE ON portal.approval
FOR EACH STATEMENT EXECUTE FUNCTION portal.refuse_approval_change();
