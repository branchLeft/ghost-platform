---
bump: minor
---
With `source: database` and `sshEntry`, the controller builds each customer's stack and owner from the customer's own register row, not from the test tenant's file, and confirms the row itself before any step. A new required `customerStack` section gives the facts the register does not hold (size, database host and port, object storage region and endpoint). A configuration with `source: database` and `sshEntry` refuses to start until that section is added, so add it before installing this version.
