---
"@branchleft/ghost-platform-render-core": patch
---

A gateway tenant's Ghost now sets `NODE_EXTRA_CA_CERTS` to the storage gateway's CA file, so its uploads can reach the gateway over TLS. The file is placed on the app host by the controller in a later part; until then Node only warns.
