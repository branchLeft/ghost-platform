---
'ghost-platform': patch
---

The provisioning controller's register export writes each placed tenant's tier, host and uid, leaves out departed tenants, and is written 0640 so the ring controller's account can read it.
