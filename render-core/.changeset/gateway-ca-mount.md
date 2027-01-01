---
'@branchleft/ghost-platform-render-core': patch
---

A gateway tenant's Ghost container mounts its read-only gateway CA volume at `/var/lib/ghost/gateway-ca`, so `NODE_EXTRA_CA_CERTS` points at a file that exists.
