-- The customer's byline: the name on their posts before they change it, given at sign-up with
-- the publication's own words. One new nullable column on the register, its check (the same
-- one-line rule as the words, at 100 characters), and a third form of portal.accept_signup that
-- takes it. Additive: the release in service calls the four-argument form, which is unchanged and
-- stays. Erasure empties the byline with the other words.
ALTER TABLE "portal"."tenant_register" ADD COLUMN "byline" text;--> statement-breakpoint
ALTER TABLE "portal"."tenant_register" ADD CONSTRAINT "tenant_register_byline_shape" CHECK (char_length("portal"."tenant_register"."byline") <= 100 AND "portal"."tenant_register"."byline" ~ '^(?![-\s])[^\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$');--> statement-breakpoint
-- The sign-up with the customer's words and byline. As the four-argument form does, it makes the
-- record through the two-argument form, which holds every rule about the subject and the site
-- name, then adds the words and the byline to the row it made, in the same transaction, so a
-- refused word leaves no sign-up. A repeat of the same sign-up writes nothing, as before. Runs with
-- its owner's rights, for the same reason as the others, and names every object by schema.
CREATE FUNCTION portal.accept_signup(p_subject text, p_name text, p_publication_name text, p_tagline text, p_byline text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_outcome text;
BEGIN
  v_outcome := portal.accept_signup(p_subject, p_name, p_publication_name, p_tagline);
  IF v_outcome = 'created' THEN
    UPDATE portal.tenant_register AS r
       SET byline = p_byline
     WHERE r.tenant_name = p_name;
  END IF;
  RETURN v_outcome;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION portal.accept_signup(text, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
-- The four-argument form (migration 0036) is replaced to keep the name the row already holds: a
-- sign-up tied to a running trial is given the trial's publication name as the row is made (below),
-- and a sign-up with no name of its own must not overwrite it with nothing.
CREATE OR REPLACE FUNCTION portal.accept_signup(p_subject text, p_name text, p_publication_name text, p_tagline text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_outcome text;
BEGIN
  v_outcome := portal.accept_signup(p_subject, p_name);
  IF v_outcome = 'created' THEN
    UPDATE portal.tenant_register AS r
       SET publication_name = COALESCE(p_publication_name, r.publication_name), tagline = p_tagline
     WHERE r.tenant_name = p_name;
  END IF;
  RETURN v_outcome;
END
$$;
--> statement-breakpoint
-- Tenant erasure also empties the byline with the two words: it is the customer's own data. This
-- replaces migration 0036's erasure function whole, with the same guard and the same steps.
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
     SET publication_name = NULL, tagline = NULL, byline = NULL
   WHERE t.tenant_id = p_tenant_id
     AND (t.publication_name IS NOT NULL OR t.tagline IS NOT NULL OR t.byline IS NOT NULL);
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
--> statement-breakpoint
--> statement-breakpoint
-- A sign-up tied to a running trial takes the trial's publication name, when the sign-up gave
-- none of its own. The trial already holds the name the visitor typed (demo_request, NOT NULL),
-- so the same tie that links the register row to the trial copies it, once, as the row is made.
-- The name is copied only when it passes the register's own shape rules, so a name that would
-- break the insert is left out, not copied. A sign-up with a name keeps it. Additive: the
-- function is replaced whole; the tie rule itself is unchanged from 0035.
CREATE OR REPLACE FUNCTION "portal"."tenant_register_demo_link"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	-- The states of a trial its customer can still use. The one place they are set.
	running CONSTANT text[] := ARRAY['LIVE', 'REBUILDING', 'EXTENDED', 'EXPIRING'];
BEGIN
	IF NEW.demo_id IS NULL AND NEW.account_id IS NOT NULL THEN
		IF (
			SELECT count(*)
			FROM portal.account a
			JOIN portal.demo_request r ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
			WHERE a.account_id = NEW.account_id
			AND (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1) = ANY (running)
		) = 1 THEN
			SELECT r.demo_id, CASE
					WHEN NEW.publication_name IS NULL
						AND char_length(r.publication_name) <= 100
						AND r.publication_name ~ '^(?![-\s])[^\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$'
					THEN r.publication_name
					ELSE NEW.publication_name
				END
			INTO NEW.demo_id, NEW.publication_name
			FROM portal.account a
			JOIN portal.demo_request r ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
			WHERE a.account_id = NEW.account_id
			AND (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1) = ANY (running);
		END IF;
	END IF;
	RETURN NEW;
END
$$;
