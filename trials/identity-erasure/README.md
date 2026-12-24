# Identity erasure trial

This folder is a draft trial. It is never merged. It runs only in GitHub's CI,
on a pull request, against a throwaway Zitadel v4.19.4 and PostgreSQL in
containers. Nothing here sends anything to a live log-in service, and nothing
runs on a laptop.

The question it answers: when a person is removed from Zitadel, what personal
data is left behind, what does blanking their event payloads change, and does
the service keep working afterwards? It also asks whether a machine user with
one new role can do the removal and nothing more.

Every answer is one line `RESULT <id>: <finding>`. The same lines are printed
again together at the end and written to the job summary. The job goes red
only when the trial itself breaks, for example when a setup step fails or an
answer has an unexpected shape. A refused call is an answer, not a breakage.

## Files

- `trial.py` runs the trial. It needs Docker, so it runs only in CI.
- `pure.py` holds the helpers that touch no network: the cut that builds the
  role config, the payload blanking, the search statement and the result line.
- `test_pure.py` tests those helpers. Run with `python3 -m unittest test_pure`.
- `compose.override.yml` adds to `services/identity/local/compose.yml`, which
  is not edited. It sets the image, the config file and a second copy service.

## What each question means

Part A: can the restricted machine user do its job and nothing more?

- A1: it lists all people of the `customers` organisation, page by page.
- A2: it removes one person with no grant.
- A3: it removes five people and polls until each is gone from its search.
- A4: it tries eleven things it must not do (set a password, change an address,
  make a person, deactivate, add a member, list or remove people of another
  organisation, list organisations in two ways, read or remove itself). After
  each one it checks that nothing changed.
- A5: the same list with the built-in `ORG_USER_MANAGER` role, for comparison.
- A6: only if A1 or A2 was refused, it tries one extra permission at a time to
  find the smallest addition that works.
- A7: it removes a person who has a role grant, an open session and a verified
  address. The session is read after the removal.

Part B: what a removal leaves, and what blanking does.

- B1: it searches every column that can hold text for the address, the names,
  the login name and the password hash, one value at a time. That covers text,
  varchar, character, name, json, jsonb, arrays of text, hstore, enums and
  domains over those, and bytea. A coverage line prints how many tables and
  columns were searched and which types were left out. A second line prints
  how many large objects the database has; their bytes are not searched.
  The hash is read first, and its value is never printed.
- B2: it takes a `pg_dump` of the database before any blanking.
- B3: it blanks the personal values in the removed person's event rows, in one
  transaction, then searches again.
  Two people are removed and blanked with the same marker; the searches and
  the other checks follow the first of them.
- B4: it checks that the service answers, that the control person can sign in
  (tried again for up to two minutes, with the time it took),
  that a new person with a fresh address can be made, that the removed person's
  events can be read, and how many error lines the log has since the blanking.
  The removed address is not used in B4.
- B5: it restarts the container and runs B4 again.
- B7: it first upgrades a copy restored from the B2 dump without any blanking,
  as a control. Then it upgrades the blanked service to v4.23.2, prints the
  image digest, and runs B4 again.
- B10: after the upgrade, it asks once whether the removed address may sign up
  again. It is the only check that uses the removed address. Nothing is
  searched on that database after it.
- B6: it restores the database into v4.19.4, empties the working tables the
  service fills from its events (not the instance's own), lets the service fill
  them again, compares the row counts, lists the events it could not process,
  and runs B4 again. It does so twice: on the copy from before the blanking, as
  a control, and on the copy from after it.
- B8: it restores the B2 dump into the v4.19.4 service, searches, blanks again
  from a list of event ids kept outside the database, and searches again.
- B9: it lists the triggers, the rules and the columns of the event table.

## Limits

- The job has a 35 minute limit. Every RESULT line is written to the job
  summary when it is known, and each part starts with a line giving the
  seconds used so far. Part B starts several containers, and the
  upgrade pulls an image. If the limit is hit, the job goes red and the lines
  printed so far are the only answers.
- The SMTP sink is never started. Password reset asks for its code to be
  returned to the caller, so no mail is sent.
- Views are not searched; they hold no rows of their own. Large objects are
  counted but not searched.
- The job runs only for pull requests from the branch `agent/identity-erasure-trial`.
- A part that breaks does not stop the next part. The job goes red at the end.
