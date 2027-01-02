---
"@branchleft/ghost-platform-ring-controller": patch
---

The per-tenant bump now refuses to start a colour switch without a verified dump of that tenant, and puts the drain flag back when a switch fails. A failure to put the flag back ends the bump as failed-unsafe and pages.
