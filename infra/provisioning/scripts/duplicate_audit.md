# duplicate_audit.py

Counts the (email, recipient) pairs above one in a tenant's restored Ghost
database: a recipient with more than one delivery row for the same email, which
is what a double send leaves behind.

- Read-only: one `SELECT` with two counts, run by `mysql` in the pinned recovery
  image, the password as an environment value.
- Output is counts only (`recipient_rows`, `duplicate_pairs`). No address, member
  id or row content is read into the report or an error message.
- An unreadable database, a failing query, or output that is not two whole
  non-negative integers is `DuplicateAuditError`. It is never read as zero.
- Any pair above one is `DuplicatesFoundError`.

Called only by `scratch_preflight.run_gate`, after the manifest comparison, on
the scratch copy. Nothing schedules it, and no swap path calls the pre-flight
yet; the tests are `test_duplicate_audit.py` (fake runner) and the gate tests in
`test_scratch_preflight.py` (real restore, CI only).
