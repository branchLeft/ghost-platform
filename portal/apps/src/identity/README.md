# Identity attach: the two programs and the two files

An approved customer's sign-up holds a placeholder for its identity organisation until a
later step makes the organisation. That step is split so that no one process holds both
secrets:

- **`awaitingMain.ts`** reads the sign-ups waiting for an organisation from the portal
  database and writes the work list file. It runs as the identity attacher login
  (`IDENTITY_DATABASE_URL_FILE`) and holds no identity credential.
- **The identity command** (`services/identity`, its `attach` command) reads the work list,
  makes each organisation and its first user, and writes the results file. It holds the
  identity credential and no database login, and refuses to start if one is set.
- **`recordMain.ts`** reads the results file and records each organisation against its
  account in the portal database, through the same login, and holds no identity credential.

The two files are all the sides share. Both are one JSON object in UTF-8, version 1, written
whole (a temporary file in the same folder, mode 0600, flushed, renamed), in a folder only
root may enter. A reader refuses any unknown key. File paths come from `IDENTITY_AWAITING_FILE`
and `IDENTITY_RESULTS_FILE`.

## Work list: `awaiting.json`

```json
{
  "version": 1,
  "awaiting": [
    {
      "accountId": "<uuid, lower-case>",
      "siteName": "<site name>",
      "signupKey": "<64 lower-case hex>"
    }
  ]
}
```

- From `portal.signups_awaiting_organisation()`: oldest first, at most 100 entries. An empty
  list is `"awaiting": []` and is still written, so a reader never sees a stale one.
- `signupKey` is the SHA-256 (hex) of the sign-in subject. The identity command lists the
  prospect organisation's users, hashes each user id, and matches. It must not copy the key,
  the subject or an address into a log or a file.
- `siteName` names the organisation, `tenant-<siteName>`.

## Results: `results.json`

```json
{
  "version": 1,
  "results": [
    { "accountId": "<uuid>", "outcome": "attached", "organisationId": "<organisation id>" },
    { "accountId": "<uuid>", "outcome": "failed", "code": "NO_MATCH" }
  ]
}
```

- `organisationId`: 1 to 128 characters of `A-Z a-z 0-9 _ -`, starting with a letter or digit,
  so never `pending:`, `none:` or `erased:`.
- `code` is one of `INVALID_ITEM`, `INSTANCE_NOT_READY`, `NO_MATCH`, `AMBIGUOUS_MATCH`,
  `ADDRESS_NOT_VERIFIED`, `PERSON_NOT_ACTIVE`, `SIGNUP_ALREADY_ATTACHED`, `ORG_DRIFT`,
  `GRANT_DRIFT`, `USER_DRIFT`, `USERNAME_TAKEN`, `IDENTITY_SERVICE_ERROR`, `INTERNAL_ERROR`.
  Nothing else is written for a failure: no message, name or address.
- At most 100 entries and one per `accountId`, only accounts that were in the work list.
- A malformed file is refused whole: nothing of it is recorded.

## What the record program does with it

For each `attached` entry it calls `portal.attach_organisation(account, organisation)`, which
changes the placeholder to the organisation once, on the account and its register row, and
never for a tenant that departed or was never approved and placed. A `failed` entry changes
nothing; its code is logged against the account. Each log line is an account id and a fixed
word (`recorded`, `not_attachable`, `drift`, `refused: <reason>`, `failed: <code>`): never a
name, key, organisation id or address.

Exit 0 when every entry was recorded or already recorded, was unattachable because the tenant
departed, or was a failure the identity command reported. Exit 1 on drift (the account already
holds a different organisation), a refusal (an id that is not plain, one another account holds,
an unknown account, or an account the work list did not name), or a malformed file.

The identity command exits 0 when every entry is attached, 1 when any failed, 2 when it would
not start (bad JSON, version not 1, a duplicate account, more than 100 entries; no results
file is written then).
