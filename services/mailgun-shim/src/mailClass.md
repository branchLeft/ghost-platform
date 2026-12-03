# mailClass.ts

## The classes

`transactional` is mail a member is waiting on (sign-in links); `bulk` is a
newsletter. They are the same two names the mail collector uses.

## The rule

The one rule that decides a queued message's class is the mail collector's own
rule (`mailClassOf` in `services/mail-collector`): only a non-empty email id
names a campaign. A null or empty id is sign-in mail, which is also why the
shim writes no `X-Ghost-Email-Id` header for it. The SMTP front door always
enqueues a null id, so mail submitted over SMTP can never be bulk.

## The sort key

`MAIL_CLASS_RANK` is the same rule as a SQL sort key for `claimForDrain`: 0 for
transactional, 1 for bulk, so transactional rows sort first. It is kept next to
`mailClassOf`, and a test asks both of every case so they cannot drift apart.
