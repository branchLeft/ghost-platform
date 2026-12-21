---
bump: minor
---
Approvals can carry the portal's signature, kept in the state file under `approval_signatures`. Signing stays off until the service is wired to a key. Once the new state file is written, an older version refuses to read it.
