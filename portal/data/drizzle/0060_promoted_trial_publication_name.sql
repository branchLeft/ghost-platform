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
			SELECT r.demo_id INTO NEW.demo_id
			FROM portal.account a
			JOIN portal.demo_request r ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
			WHERE a.account_id = NEW.account_id
			AND (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1) = ANY (running);
			IF NEW.publication_name IS NULL THEN
				SELECT r.publication_name INTO NEW.publication_name
				FROM portal.account a
				JOIN portal.demo_request r ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
				WHERE a.account_id = NEW.account_id
				AND (SELECT e.to_state FROM portal.demo_state_event e WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1) = ANY (running)
				AND char_length(r.publication_name) <= 100
				AND r.publication_name ~ '^(?![-\s])[^\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$';
			END IF;
		END IF;
	END IF;
	RETURN NEW;
END
$$;
--> statement-breakpoint
-- The four-argument sign-up (0036) sets the publication name after the insert, so a NULL it was
-- given would overwrite the name the trigger just copied. A sign-up that gave none keeps the copy.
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
