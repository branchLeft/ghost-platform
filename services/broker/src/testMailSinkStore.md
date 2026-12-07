# testMailSinkFiles.ts and testMailSinkServer.ts

The test mail sink (`testMailSink.ts`, `testMailDivert.ts`) holds an arrival mail for a
reserved `.invalid` address instead of sending it. The sender (the control plane's
lifecycle worker on ops1, which runs as timer passes) and the runner's read cannot share
one process's memory. So the sink has a store both reach, and the read is a process of
its own.

## FileMailSink (`testMailSinkFiles.ts`)

A `MailSinkStore` over a directory. One subdirectory per address (the SHA-256 of the
lower-cased address: no part of an address reaches a path), one JSON file per mail.

- `put` refuses an address outside the reserved class and writes nothing for it. A mail
  is written to a temporary name and renamed into place, so a reader never sees half of
  one. Expired mail, in any address directory, is removed at the same time, and so is a
  claim (see `take`) older than the retention, which a reader that died between its claim
  and its delete leaves behind.
- `take` claims each file by renaming it, which only one reader can win, opens it with
  `O_NOFOLLOW` and `O_NONBLOCK`, accepts a regular file under 64 KiB that parses as one entry (anything
  else is dropped, never returned), deletes it, and returns the unexpired ones oldest
  first. A mail is returned once.
- Retention is one hour (`SINK_RETENTION_MS`), the same as the in-memory store.

The sender only puts and the reader only takes. They may run as different accounts in one
group: the files are made `0660` and the directories `0770`, and the unit that runs them
sets the umask and the group. Nothing here chooses the directory or the accounts.

## The read process (`testMailSinkServer.ts`, entry `testMailSinkMain.ts`)

`POST /test-mail/read`, `Authorization: Bearer <token>`, body `{"address": "..."}` (at
most 2 KiB). Every other method and path is 404. The answer is `answerSinkRead`'s, in its
order: no token configured 404, wrong or missing token 401 (nothing read), address
outside the class or nothing held 404, otherwise 200 `{"messages": [...]}` and the mail
is deleted. 400 is a body that is not one address, 413 a body over the cap, 503 a token
file that exists and cannot be read.

The token file is read on every request: the route is absent while the file is absent or
empty, and a rotated token applies at once. The process holds the token file and the sink
directory and nothing else (no signing key, no database login, no mailer), which is why
the read is not mounted in the worker that holds those.

Settings, all required, from the environment: `SINK_LISTEN_HOST` (one address, never the
wildcard), `SINK_PORT`, `SINK_DIR`, `SINK_TOKEN_FILE` (absolute paths). The one exception
to the wildcard rule is `SINK_LISTEN_HOST=0.0.0.0` together with
`SINK_WILDCARD_IN_CONTAINER=yes` (exactly `yes`): inside a container the listen address is
the container's own and the exposure is set by the address the host publishes the port on.
Every other wildcard (`::`, `0`, empty) is refused with or without the flag. Logs carry reason
codes only, never a token, an address or a mail.

## Not here

The unit that runs the reader, the directory's owner and group, and the edge route that
makes the read reachable from outside ops1.
