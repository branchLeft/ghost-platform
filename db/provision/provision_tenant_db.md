# provision_tenant_db.py

## Overview

Idempotent create of one tenant's database, dedicated user and grants.

Not run for a new tenant: the provisioning controller creates a tenant's database
and user on `db-t1`, and no person runs a command for it. On db1 the script runs
only for accounts db1 already has, through the `db1_grants` role in shared-infra,
which stops rather than create an account. No person runs it by hand on db1 either:
there is no `--admin-user root` invocation for a tenant, and a runbook must not
give one.

Connects over the Unix socket, never TCP: `root` only ever exists as
`'root'@'localhost'` (the official mysql image's own default -- nothing
here adds a `MYSQL_ROOT_HOST`), which the client library only reaches via a
socket. Widening root to a TCP-reachable host purely so this script could
use it would be a strictly worse trade for the one script that already
runs locally. `MYSQL_PWD` -- never an argument, which would land in shell
history and the process table -- still applies over a socket connection
exactly as it would over TCP.

Re-running against an existing tenant changes nothing about its password:
`CREATE USER IF NOT EXISTS` is a no-op when the account already exists, so
this is safe to run again to reapply a raised `MAX_USER_CONNECTIONS`.

The database-level GRANT target is escaped before it is sent: a bare `_`
is a one-character wildcard in MySQL, and the `ghost_` prefix itself
contains one. Without the escape, the grant for `a-b` (database `ghost_a_b`)
would also cover `ghost_a1b`, another tenant's database.

A re-run on an existing account ADDS the escaped row beside the old one and
does not remove it. The old unescaped row (for example `ghost_blog`.*) stays
until it is revoked by hand. REVOKE must use the exact stored form: the
unescaped target removes only the old row, and the escaped target removes
only the new one. A form that is not stored fails with error 1141.

Self-managed MySQL is what makes this one script rather than two: an
earlier component could create the database and user but had no
privileged credential able to set `MAX_USER_CONNECTIONS`, so a platform
admin ran that ALTER by hand against the managed database afterwards. Here
the same credential that creates the account can cap it in the same
statement batch.
