-- A sign-up is tied to the trial it came from (migration 0032), once, as its register row is
-- made. That rule counted a trial only while its state was LIVE. A trial that had been extended,
-- was in its last days or was being rebuilt is one its customer can still use, and a sign-up made
-- then was left with no trial for good: the customer could not ask for their site, and the owner
-- could not approve it.
--
-- The function is replaced whole, with those three states counted too. Every other rule is as
-- before: the same verified person, exactly one such trial or no link, and a trial that has ended,
-- failed or was stopped does not count. A sign-up already made is not changed.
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
		END IF;
	END IF;
	RETURN NEW;
END
$$;
