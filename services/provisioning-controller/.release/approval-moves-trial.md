---
bump: minor
---
In database mode the provisioning API now reads the register as the read-only `portal_provisioning_api` role and takes each tenant's trial id from it; a tenant with no linked trial gets 404 `demo-not-found` and cannot ask. Apply portal migration 0032 and its role provisioning before releasing this.
